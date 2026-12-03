import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { companies, fits, leads, reevaluations, signalFirstSeen, signals } from "../db/schema";
import type { ApplyContext } from "../jobs/after-commit";
import type { Tx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";
import { evaluateCompany } from "../rules/evaluate";

/** The parts of a pass that tests replace. */
export interface PassSteps {
  /** Merges the company's landed facts and posts results into its signals. */
  merge(tx: Tx, companyId: string, now: Date, ctx: ApplyContext): Promise<void>;
}

export const PASS_STEPS: PassSteps = {
  merge: async () => {},
};

/** Recomputes the company's derived state and settles the marks it read; the caller holds the company lock. */
export async function reevaluateCompany(
  tx: Tx,
  companyId: string,
  now: Date,
  ctx: ApplyContext,
  steps: PassSteps = PASS_STEPS,
): Promise<void> {
  const [mark] = await tx
    .select({
      requested: reevaluations.requested,
      done: reevaluations.done,
      mergeAt: reevaluations.mergeAt,
      evidenceAt: reevaluations.evidenceAt,
    })
    .from(reevaluations)
    .where(eq(reevaluations.companyId, companyId));
  const requested = mark?.requested ?? 0;
  const done = mark?.done ?? 0;
  if (mark?.mergeAt != null && mark.mergeAt > done) await steps.merge(tx, companyId, now, ctx);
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
  await evaluateCompany(tx, companyId, now);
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
  ctx.logger.debug({ companyId, requested }, "company re-evaluated");
}
