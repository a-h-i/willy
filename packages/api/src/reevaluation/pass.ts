import { type FlowIssueKind, POSTS_NODES } from "@willy/shared";
import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { mergeCloud } from "../cloud/match";
import { buildVersion } from "../config";
import { mergeContacts } from "../contacts/merge";
import { companies, fits, leads, reevaluations, signalFirstSeen, signals } from "../db/schema";
import { renameFromSite } from "../flows/enrich";
import { mergeFacts } from "../flows/facts";
import { followUp } from "../flows/follow-up";
import { stampLanded } from "../flows/merge";
import { mergePosts } from "../flows/posts";
import { mergeKeywords } from "../industry/keywords";
import { industryStep } from "../industry/match";
import { errorMessage } from "../issues/record";
import type { ApplyContext } from "../jobs/after-commit";
import type { Tx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";
import { touch } from "../live/touch";
import { reconcileFlags } from "../qualify/reflag";
import { mergeTraits } from "../research/traits";
import { evaluateCompany } from "../rules/evaluate";

/** The parts of a pass that tests replace. */
export interface PassSteps {
  /** Merges the company's landed facts, traits and posts results, its contacts and its cloud matches into its signals. */
  merge(this: PassSteps, tx: Tx, companyId: string, now: Date, ctx: ApplyContext): Promise<void>;
  /** Rewrites the company's cloud signals from its addresses. */
  cloud: typeof mergeCloud;
  /** Rebuilds the company's keywords and queues embeds for their new texts. */
  keywords: typeof mergeKeywords;
  /** Rewrites the company's industry tags from its keywords' matches. */
  industries: typeof industryStep;
  /** Names a company still named by its domain after its site. */
  name: typeof renameFromSite;
}

const MERGE_FAILED: FlowIssueKind = "merge_failed";

/** Merges facts, then traits read from the current brief, then posts with their stamp at the newest posts landing, then contacts from the merged facts (its error stripped to the cause's message, so no query values are logged), then the cloud matches through `cloud`, then the keywords through `keywords`, then the site's name through `name`, each in its own savepoint; a failing merge records one Issue and the pass goes on. */
export const PASS_STEPS: PassSteps = {
  async merge(tx, companyId, now, ctx) {
    const [company] = await tx
      .select({ id: companies.id, domain: companies.domain, name: companies.name })
      .from(companies)
      .where(eq(companies.id, companyId));
    if (!company) return;
    const { domain } = company;
    await followUp(
      tx,
      ctx,
      { domain, merge: "facts" },
      async (sp, spCtx) => {
        await mergeFacts(sp, company, now, spCtx);
      },
      MERGE_FAILED,
    );
    await followUp(
      tx,
      ctx,
      { domain, merge: "traits" },
      async (sp) => {
        const outcome = await mergeTraits(sp, company.id, now);
        ctx.logger.debug({ companyId, outcome }, "traits merged");
      },
      MERGE_FAILED,
    );
    await followUp(
      tx,
      ctx,
      { domain, merge: "posts" },
      async (sp, spCtx) => {
        await mergePosts(sp, company, now, spCtx);
        await stampLanded(sp, company.id, "posts", POSTS_NODES);
      },
      MERGE_FAILED,
    );
    await followUp(
      tx,
      ctx,
      { domain, merge: "contacts" },
      async (sp) => {
        const merged = await mergeContacts(sp, company.id, now).catch((err: unknown) => {
          throw new Error(errorMessage(err));
        });
        ctx.logger.debug({ companyId, ...merged }, "contacts merged");
      },
      MERGE_FAILED,
    );
    await followUp(
      tx,
      ctx,
      { domain, merge: "cloud" },
      async (sp) => {
        await this.cloud(sp, company.id, now);
      },
      MERGE_FAILED,
    );
    await followUp(
      tx,
      ctx,
      { domain, merge: "keywords" },
      async (sp) => {
        await this.keywords(sp, company.id, now);
      },
      MERGE_FAILED,
    );
    await followUp(
      tx,
      ctx,
      { domain, merge: "name" },
      async (sp) => {
        await this.name(sp, company.id);
      },
      MERGE_FAILED,
    );
  },
  cloud: mergeCloud,
  keywords: mergeKeywords,
  industries: industryStep,
  name: renameFromSite,
};

/** Recomputes the company's derived state and settles the marks it read, marking fits due only when `markFits` or, by default, a mark since the last pass did not hold fits; a failing industry step records one Issue and the pass goes on. The caller holds the company lock. Locks in order: the company (caller), the merged signal rows (facts, posts, contacts, then cloud after every range state row FOR SHARE), its keyword rows, its queued and leased flow-step jobs when it ends the first pass, any embed job it queues, every anchor row FOR SHARE then its tag rows, current fit rows (stale marks, then flag copies in service id order), the mark row. */
export async function reevaluateCompany(
  tx: Tx,
  companyId: string,
  now: Date,
  ctx: ApplyContext,
  steps: PassSteps = PASS_STEPS,
  opts: { markFits?: boolean } = {},
): Promise<void> {
  const [mark] = await tx
    .select({
      requested: reevaluations.requested,
      done: reevaluations.done,
      mergeAt: reevaluations.mergeAt,
      evidenceAt: reevaluations.evidenceAt,
      fitsAt: reevaluations.fitsAt,
    })
    .from(reevaluations)
    .where(eq(reevaluations.companyId, companyId));
  const requested = mark?.requested ?? 0;
  const done = mark?.done ?? 0;
  if (mark?.mergeAt != null && mark.mergeAt > done) await steps.merge(tx, companyId, now, ctx);
  await followUp(
    tx,
    ctx,
    { companyId, merge: "industries" },
    async (sp) => {
      await steps.industries(sp, companyId, now);
    },
    MERGE_FAILED,
  );
  await tx.execute(sql`
    INSERT INTO ${signalFirstSeen} (company_id, key, first_seen_at)
    SELECT ${signals.companyId}, ${signals.key}, min(${signals.observedAt})
    FROM ${signals}
    WHERE ${signals.companyId} = ${companyId}
      AND ${signals.key} IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM ${signalFirstSeen}
        WHERE ${signalFirstSeen.companyId} = ${signals.companyId}
          AND ${signalFirstSeen.key} = ${signals.key})
    GROUP BY ${signals.companyId}, ${signals.key}
    ORDER BY ${signals.key}
    ON CONFLICT DO NOTHING`);
  if (mark?.evidenceAt) {
    await tx
      .update(companies)
      .set({
        lastEnrichedAt: sql`greatest(${companies.lastEnrichedAt}, ${mark.evidenceAt.toISOString()}::timestamptz)`,
      })
      .where(eq(companies.id, companyId));
  }
  await tx
    .update(fits)
    .set({ staleAt: now })
    .where(
      and(
        eq(fits.companyId, companyId),
        isNull(fits.supersededAt),
        isNull(fits.staleAt),
        isNotNull(fits.mergeSeq),
        lt(
          fits.mergeSeq,
          sql`(SELECT ${companies.mergeSeq} FROM ${companies} WHERE ${companies.id} = ${companyId})`,
        ),
        sql`EXISTS (SELECT 1 FROM ${leads} WHERE ${leads.companyId} = ${companyId} AND ${isProspect})`,
      ),
    );
  await reconcileFlags(tx, companyId, now, buildVersion());
  const markFits = opts.markFits ?? (mark?.fitsAt != null && mark.fitsAt > done);
  await evaluateCompany(tx, companyId, now, { markFits, logger: ctx.logger });
  await tx
    .update(reevaluations)
    .set({
      done: requested,
      requestedAt: sql`CASE WHEN ${reevaluations.requested} > ${requested} THEN ${now.toISOString()}::timestamptz ELSE ${reevaluations.requestedAt} END`,
      attempts: 0,
      retryAt: null,
      lastError: null,
    })
    .where(and(eq(reevaluations.companyId, companyId), lt(reevaluations.done, requested)));
  touch(tx, { kind: "lead", companyId });
  touch(tx, { kind: "card", companyId });
  touch(tx, { kind: "queue" });
  touch(tx, { kind: "pipelines" });
  ctx.logger.debug({ companyId, requested }, "company re-evaluated");
}
