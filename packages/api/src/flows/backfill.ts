import { and, eq, sql } from "drizzle-orm";
import { companies, enrichSteps, flowResults, flowRuns } from "../db/schema";
import type { ApplyContext } from "../jobs/after-commit";
import type { Tx } from "../jobs/queue";
import { requestReevaluation } from "../reevaluation/mark";
import { queueFactsSteps, startFacts } from "./facts";
import { queuePostsSteps } from "./posts";

/** True for a company stamped past `pages` that has never had a facts run. */
export const unstartedRun = and(
  sql`NOT EXISTS (SELECT 1 FROM ${flowRuns} WHERE ${flowRuns.companyId} = ${companies.id})`,
  sql`EXISTS (SELECT 1 FROM ${enrichSteps}
    WHERE ${enrichSteps.companyId} = ${companies.id} AND ${enrichSteps.step} = 'pages')`,
);

/** Claim priority of background work, such as a prospects refresh: after live flow steps (0) and automatic fits. */
export const BACKFILL_PRIORITY = -1;

/** Starts the company's facts run, lands its site result and queues its facts and posts steps at `priority`; false when a run already exists and `restart` is unset. The caller holds the company lock. */
export async function startFactsRun(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  now: Date,
  ctx: ApplyContext,
  priority: number,
  restart = false,
): Promise<boolean> {
  // Lock order: company, then the site result, then the run, as a crawl stores site before it starts the run.
  const site = and(eq(flowResults.companyId, company.id), eq(flowResults.node, "site"));
  await tx.select({ node: flowResults.node }).from(flowResults).where(site).for("update");
  if (!(await startFacts(tx, company, now, restart))) return false;
  await tx.update(flowResults).set({ landedAt: now }).where(site);
  await queueFactsSteps(tx, company, now, ctx, priority);
  await queuePostsSteps(tx, company, now, priority);
  await requestReevaluation(tx, company.id, now, { merge: true, logger: ctx.logger });
  ctx.logger.debug({ companyId: company.id }, "facts run started");
  return true;
}
