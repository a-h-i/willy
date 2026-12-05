import { researchRequirement } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, sql } from "drizzle-orm";
import { inFirstPass } from "../companies/first-pass";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { companies, companyResearch, jobs, leads } from "../db/schema";
import { type IssueRecorder, noIssues, recordSweepFailure } from "../issues/record";
import type { Tx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";
import { touch } from "../live/touch";
import { getLlmSettings } from "../settings/repo";
import {
  researchActive,
  researchDecision,
  researchDueSql,
  researchReady,
  startResearch,
  traitsDueSql,
} from "./due";
import { pruneResearch, recordSkip } from "./store";

/** How long a research or traits job may wait unclaimed before the pass ends it. */
export const UNCLAIMED_MS = 86_400_000;
const KEEP_LAST = 3;

/** Ends research and traits jobs queued for a day: research as a timed-out `no_worker` skip carrying its job id, traits with no row; returns how many. */
async function endUnclaimed(tx: Tx, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - UNCLAIMED_MS).toISOString();
  const ended = await tx
    .update(jobs)
    .set({ status: "done", result: null, updatedAt: now })
    .where(
      and(
        sql`${jobs.type} IN ('research', 'traits')`,
        eq(jobs.status, "queued"),
        sql`${jobs.createdAt} <= ${cutoff}::timestamptz`,
      ),
    )
    .returning({
      id: jobs.id,
      type: jobs.type,
      companyId: jobs.companyId,
      provider: sql<string>`${jobs.payload}->'model'->>'provider'`,
      model: sql<string>`${jobs.payload}->'model'->>'model'`,
    });
  for (const job of ended) {
    if (job.type !== "research" || job.companyId === null) continue;
    const model = { provider: job.provider, model: job.model };
    await recordSkip(tx, job.companyId, "no_worker", model, now, job.id);
  }
  if (ended.length > 0) {
    touch(tx, { kind: "queue" });
    touch(tx, { kind: "pipelines" });
  }
  return ended.length;
}

/** Ends research and traits left unclaimed for a day, queues due research or traits for up to `limit` prospects at normal priority, oldest latest attempt first, and prunes old attempts of up to `limit` companies. */
export async function researchPass(
  db: Db,
  now: Date,
  limit = 200,
  opts: { issues?: IssueRecorder; logger?: Logger } = {},
): Promise<{ queued: number; ended: number; pruned: number }> {
  const { issues = noIssues, logger = silentLogger } = opts;
  const ended = await db.transaction((tx) => endUnclaimed(tx, now));
  let queued = 0;
  const setting = (await getLlmSettings(db)).research;
  if (setting !== null) {
    const id = sql`${companies.id}`;
    const due = await db
      .select({ id: companies.id, domain: companies.domain, name: companies.name })
      .from(companies)
      .innerJoin(leads, eq(leads.companyId, companies.id))
      .where(
        and(
          isProspect,
          sql`NOT ${researchActive(id)}`,
          researchReady(id, now),
          sql`(${researchDueSql(id, now, researchRequirement(setting))} OR ${traitsDueSql(id, now)})`,
        ),
      )
      .orderBy(
        sql`(SELECT max(r.finished_at) FROM ${companyResearch} r WHERE r.company_id = ${id}) ASC NULLS FIRST`,
        asc(companies.domain),
      )
      .limit(limit);
    for (const company of due) {
      try {
        const started = await db.transaction(async (tx) => {
          if (!(await lockCompany(tx, company.id))) return false;
          const firstPass = await inFirstPass(tx, company.id);
          const decision = await researchDecision(tx, company.id, now, { firstPass });
          return startResearch(tx, company, decision, now);
        });
        if (started) queued++;
      } catch (err) {
        await recordSweepFailure(issues, "sweep:research", company.domain, err);
      }
    }
  }
  const crowded = await db
    .select({ companyId: companyResearch.companyId })
    .from(companyResearch)
    .groupBy(companyResearch.companyId)
    .having(sql`count(*) > ${KEEP_LAST}`)
    .limit(limit);
  const pruned = await pruneResearch(
    db,
    crowded.map((c) => c.companyId),
  );
  logger.debug({ queued, ended, pruned }, "research pass");
  return { queued, ended, pruned };
}
