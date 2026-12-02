import { EnrichStepSchema } from "@willy/shared";
import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, fits, jobs, leads, ruleResults, services } from "../db/schema";
import { type IssueRecorder, noIssues, recordSweepFailure } from "../issues/record";
import type { DbOrTx, Tx } from "../jobs/queue";
import { enqueueFit, lockFitJobs } from "./enqueue";

/** How long a queued enrich or flow step blocks fits; one queued longer waits for a capability no worker offers. */
export const SETTLE_QUIET_MS = 3_600_000;

/** The enrich steps that run as jobs keyed `enrich:<step>:<domain>`. */
const ENRICH_JOB_STEPS = EnrichStepSchema.options.filter(
  (step) => step !== "search" && step !== "facts" && step !== "posts",
);

/** True when an enrich job for the domain is leased or was queued within the quiet period, or a flow step of the company is leased or was created within it. */
export function enrichActive(domain: SQL, companyId: SQL, now: Date): SQL {
  const keys = sql.join(
    ENRICH_JOB_STEPS.map((step) => sql`${`enrich:${step}:`} || ${domain}`),
    sql`, `,
  );
  const quietSince = sql`${new Date(now.getTime() - SETTLE_QUIET_MS).toISOString()}::timestamptz`;
  return sql`(EXISTS (
    SELECT 1 FROM ${jobs}
    WHERE ${jobs.idempotencyKey} IN (${keys})
      AND (${jobs.status} = 'leased'
        OR (${jobs.status} = 'queued' AND ${jobs.updatedAt} > ${quietSince}))
  ) OR EXISTS (
    SELECT 1 FROM ${jobs}
    WHERE ${jobs.companyId} = ${companyId}
      AND (${jobs.status} = 'leased'
        OR (${jobs.status} = 'queued' AND ${jobs.createdAt} > ${quietSince}))
  ))`;
}

/** Whether the company's enrichment has settled: no step leased and none queued within the quiet period. */
export async function isSettled(
  db: DbOrTx,
  company: { id: string; domain: string },
  now: Date,
): Promise<boolean> {
  const [row] = await db.execute<{ active: boolean }>(
    sql`SELECT ${enrichActive(sql`${company.domain}::text`, sql`${company.id}::uuid`, now)} AS active`,
  );
  return row?.active === false;
}

const fitsDue = sql`${leads.userActedAt} IS NULL
  AND (${leads.fitsCheckedAt} IS NULL OR ${leads.fitsCheckedAt} < ${companies.lastEnrichedAt})`;

/** Makes the next settled sweep check the lead for fits again, for re-evaluations outside enrichment. */
export async function markFitsDue(tx: Tx, companyId: string): Promise<void> {
  await tx.update(leads).set({ fitsCheckedAt: null }).where(eq(leads.companyId, companyId));
}

/** Passing, non-disqualified rule results of active services that have no current fit. */
function passingWithoutFit(tx: Tx, companyId: string) {
  return tx
    .select({ serviceId: ruleResults.serviceId, score: ruleResults.score })
    .from(ruleResults)
    .innerJoin(services, eq(services.id, ruleResults.serviceId))
    .where(
      and(
        eq(ruleResults.companyId, companyId),
        eq(ruleResults.passed, true),
        eq(ruleResults.disqualified, false),
        eq(services.active, true),
        sql`NOT EXISTS (
          SELECT 1 FROM ${fits}
          WHERE ${fits.companyId} = ${ruleResults.companyId}
            AND ${fits.serviceId} = ${ruleResults.serviceId}
            AND ${isNull(fits.supersededAt)}
        )`,
      ),
    )
    .orderBy(asc(ruleResults.serviceId));
}

/** Queues fit jobs for one company's passing services without a current or running fit, locking fit jobs before the company; stamps the lead unless a service was skipped. */
async function queueCompanyFits(tx: Tx, companyId: string, now: Date): Promise<number> {
  const candidates = await passingWithoutFit(tx, companyId);
  const leased = await lockFitJobs(
    tx,
    companyId,
    candidates.map((c) => c.serviceId),
  );
  const [company] = await tx
    .select({ domain: companies.domain })
    .from(companies)
    .innerJoin(leads, eq(leads.companyId, companies.id))
    .where(and(eq(companies.id, companyId), fitsDue))
    .for("update", { of: companies });
  if (!company || !(await isSettled(tx, { id: companyId, domain: company.domain }, now))) return 0;
  const lockedIds = new Set(candidates.map((c) => c.serviceId));
  const passing = await passingWithoutFit(tx, companyId);
  // A service that started passing after the job locks waits for the next sweep.
  const skipped = passing.some((p) => !lockedIds.has(p.serviceId));
  let created = 0;
  for (const result of passing) {
    if (!lockedIds.has(result.serviceId) || leased.has(result.serviceId)) continue;
    const queued = await enqueueFit(tx, companyId, result.serviceId, now, {
      priority: result.score,
      expedite: false,
    });
    if (queued.created) created++;
  }
  if (!skipped) {
    await tx.update(leads).set({ fitsCheckedAt: now }).where(eq(leads.companyId, companyId));
  }
  return created;
}

/** Queues fit jobs for leads whose enrichment settled since their last fit check, one transaction per company; returns how many jobs were created. */
export async function sweepSettledFits(
  db: Db,
  now: Date,
  issues: IssueRecorder = noIssues,
  limit = 50,
): Promise<number> {
  const due = await db
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .innerJoin(leads, eq(leads.companyId, companies.id))
    .where(
      and(fitsDue, sql`NOT ${enrichActive(sql`${companies.domain}`, sql`${companies.id}`, now)}`),
    )
    .orderBy(asc(companies.domain))
    .limit(limit);
  let created = 0;
  for (const company of due) {
    try {
      created += await db.transaction((tx) => queueCompanyFits(tx, company.id, now));
    } catch (err) {
      await recordSweepFailure(issues, "sweep:fits", company.domain, err);
    }
  }
  return created;
}
