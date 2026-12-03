import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import { endFirstPass, inFirstPass } from "../companies/first-pass";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { companies, fits, jobs, leads, reevaluations, ruleResults, services } from "../db/schema";
import { type IssueRecorder, noIssues, recordSweepFailure } from "../issues/record";
import type { DbOrTx, Tx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";
import { touch } from "../live/touch";
import { enqueueFit, HIGH_PRIORITY, lockFitJobs } from "./enqueue";

/** How long a queued enrich or flow step blocks fits; one queued longer waits for a capability no worker offers. */
export const SETTLE_QUIET_MS = 3_600_000;

/** True when a step of the company is leased or was queued or retried within the quiet period, or the company's re-evaluation is outstanding. */
export function enrichActive(companyId: SQL, now: Date): SQL {
  const quietSince = sql`${new Date(now.getTime() - SETTLE_QUIET_MS).toISOString()}::timestamptz`;
  return sql`(EXISTS (
    SELECT 1 FROM ${jobs} WHERE ${jobs.companyId} = ${companyId} AND (${jobs.status} = 'leased'
      OR (${jobs.status} = 'queued' AND greatest(${jobs.createdAt}, ${jobs.updatedAt}) > ${quietSince}))
  ) OR EXISTS (
    SELECT 1 FROM ${reevaluations}
    WHERE ${reevaluations.companyId} = ${companyId} AND ${reevaluations.done} < ${reevaluations.requested}
  ))`;
}

/** Whether the company has settled: no step leased, none queued within the quiet period and no re-evaluation outstanding. */
export async function isSettled(db: DbOrTx, company: { id: string }, now: Date): Promise<boolean> {
  const [row] = await db.execute<{ active: boolean }>(
    sql`SELECT ${enrichActive(sql`${company.id}::uuid`, now)} AS active`,
  );
  return row?.active === false;
}

/** A prospect never checked for fits, enriched since its last check, or with a current fit marked stale since then. */
const fitsDueNow = sql`${isProspect} AND (
  ${leads.fitsCheckedAt} IS NULL
  OR ${leads.fitsCheckedAt} < ${companies.lastEnrichedAt}
  OR EXISTS (
    SELECT 1 FROM ${fits}
    WHERE ${fits.companyId} = ${companies.id}
      AND ${fits.supersededAt} IS NULL
      AND ${fits.staleAt} > COALESCE(${leads.fitsCheckedAt}, '-infinity'::timestamptz)
  ))`;

/** Makes the next settled sweep check the lead for fits again, for re-evaluations outside enrichment. */
export async function markFitsDue(tx: Tx, companyId: string): Promise<void> {
  await tx.update(leads).set({ fitsCheckedAt: null }).where(eq(leads.companyId, companyId));
  touch(tx, { kind: "lead", companyId });
}

/** Passing, non-disqualified rule results of active services that have no current fit, or only a stale one, with whether a stale one exists. */
function passingWithoutFit(tx: Tx, companyId: string) {
  return tx
    .select({
      serviceId: ruleResults.serviceId,
      score: ruleResults.score,
      fitReason: ruleResults.fitReason,
      hasStaleFit: sql<boolean>`EXISTS (
        SELECT 1 FROM ${fits}
        WHERE ${fits.companyId} = ${ruleResults.companyId}
          AND ${fits.serviceId} = ${ruleResults.serviceId}
          AND ${isNull(fits.supersededAt)}
          AND ${fits.staleAt} IS NOT NULL
      )`,
    })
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
            AND ${isNull(fits.staleAt)}
        )`,
      ),
    )
    .orderBy(asc(ruleResults.serviceId));
}

/** Queues fit jobs for one company's passing services whose current fit is missing or stale and not running, locking fit jobs before the company; stamps the lead unless a service was skipped, which ends a first pass. */
async function queueCompanyFits(tx: Tx, companyId: string, now: Date): Promise<number> {
  const candidates = await passingWithoutFit(tx, companyId);
  const leased = await lockFitJobs(
    tx,
    companyId,
    candidates.map((c) => c.serviceId),
  );
  if (!(await lockCompany(tx, companyId))) return 0;
  const [company] = await tx
    .select({ id: companies.id })
    .from(companies)
    .innerJoin(leads, eq(leads.companyId, companies.id))
    .where(and(eq(companies.id, companyId), fitsDueNow));
  if (!company || !(await isSettled(tx, company, now))) return 0;
  const firstPass = await inFirstPass(tx, companyId);
  const lockedIds = new Set(candidates.map((c) => c.serviceId));
  const passing = await passingWithoutFit(tx, companyId);
  // A service that started passing after the job locks waits for the next sweep.
  const skipped = passing.some((p) => !lockedIds.has(p.serviceId));
  let created = 0;
  for (const result of passing) {
    if (!lockedIds.has(result.serviceId) || leased.has(result.serviceId)) continue;
    const queued = await enqueueFit(tx, companyId, result.serviceId, now, {
      priority: firstPass ? HIGH_PRIORITY : result.score,
      expedite: false,
      trigger: result.hasStaleFit ? "evidence_changed" : (result.fitReason ?? "first"),
    });
    if (queued.created) created++;
  }
  if (!skipped) {
    await tx.update(leads).set({ fitsCheckedAt: now }).where(eq(leads.companyId, companyId));
    touch(tx, { kind: "lead", companyId });
    if (firstPass) await endFirstPass(tx, companyId);
  }
  return created;
}

/** Queues fit jobs for prospects due for fits whose enrichment settled, first-pass companies first, one transaction per company; returns how many jobs were created. */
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
    .where(and(fitsDueNow, sql`NOT ${enrichActive(sql`${companies.id}`, now)}`))
    .orderBy(sql`${companies.firstPassAt} IS NULL`, asc(companies.domain))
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
