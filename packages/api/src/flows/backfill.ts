import type { FlowIssueKind } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { companies, enrichSteps, flowResults, flowRuns } from "../db/schema";
import { errorMessage, issueRecorder } from "../issues/record";
import { type AfterCommit, type ApplyContext, runAfterCommit } from "../jobs/after-commit";
import type { Tx } from "../jobs/queue";
import { requestReevaluation } from "../reevaluation/mark";
import { queueFactsSteps, startFacts } from "./facts";
import { queuePostsSteps } from "./posts";

/** True for a company stamped past `pages` that has never had a facts run. */
const unstarted = and(
  sql`NOT EXISTS (SELECT 1 FROM ${flowRuns} WHERE ${flowRuns.companyId} = ${companies.id})`,
  sql`EXISTS (SELECT 1 FROM ${enrichSteps}
    WHERE ${enrichSteps.companyId} = ${companies.id} AND ${enrichSteps.step} = 'pages')`,
);

export interface BackfillOutcome {
  started: number;
  failed: number;
  /** Companies still waiting for a run after this pass. */
  remaining: number;
}

const BACKFILL_FAILED: FlowIssueKind = "backfill_failed";

/** Claim priority of a backfilled run's steps: after live flow steps (0). */
export const BACKFILL_PRIORITY = -1;

/** Companies past `pages` still waiting for their first run. */
export async function countUnstarted(db: Db): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(companies).where(unstarted);
  return row?.n ?? 0;
}

/** Starts the company's facts run, lands its site result and queues its facts and posts steps at `priority`; false when a run already exists. The caller holds the company lock. */
export async function startFactsRun(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  now: Date,
  ctx: ApplyContext,
  priority: number,
): Promise<boolean> {
  // Lock order: company, then the site result, then the run, as a crawl stores site before it starts the run.
  const site = and(eq(flowResults.companyId, company.id), eq(flowResults.node, "site"));
  await tx.select({ node: flowResults.node }).from(flowResults).where(site).for("update");
  if (!(await startFacts(tx, company, now))) return false;
  await tx.update(flowResults).set({ landedAt: now }).where(site);
  await queueFactsSteps(tx, company, now, ctx, priority);
  await queuePostsSteps(tx, company, now, priority);
  await requestReevaluation(tx, company.id, now, { merge: true, logger: ctx.logger });
  ctx.logger.debug({ companyId: company.id }, "facts run started");
  return true;
}

/** Starts a facts run for up to `limit` companies past `pages` with none yet, in domain order; a company that fails is recorded as an Issue and skipped. */
export async function backfillRuns(
  db: Db,
  now: Date,
  limit: number,
  logger: Logger = silentLogger,
): Promise<BackfillOutcome> {
  const candidates = await db
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(unstarted)
    .orderBy(asc(companies.domain))
    .limit(limit);
  const issues = issueRecorder(db, logger);
  let started = 0;
  let failed = 0;
  for (const { id, domain } of candidates) {
    const committed: AfterCommit[] = [];
    const ctx: ApplyContext = { logger, issues, afterCommit: (fn) => committed.push(fn) };
    try {
      const ran = await db.transaction(async (tx) => {
        if (!(await lockCompany(tx, id))) return false;
        const [company] = await tx
          .select({ id: companies.id, domain: companies.domain, name: companies.name })
          .from(companies)
          .where(and(eq(companies.id, id), unstarted));
        if (!company) return false;
        return startFactsRun(tx, company, now, ctx, BACKFILL_PRIORITY);
      });
      if (!ran) continue;
      started += 1;
      await runAfterCommit(committed, logger);
    } catch (err) {
      failed += 1;
      await issues.record({
        level: "error",
        source: "api",
        kind: BACKFILL_FAILED,
        scope: "flow",
        message: errorMessage(err),
        detail: { domain },
        err,
      });
    }
  }
  return { started, failed, remaining: await countUnstarted(db) };
}
