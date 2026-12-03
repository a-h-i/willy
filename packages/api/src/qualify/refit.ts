import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { inFirstPass } from "../companies/first-pass";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { companies, fits, jobs, leads, ruleResults, services } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";
import { enqueueFit, HIGH_PRIORITY, lockFitJobs } from "./enqueue";

/** Current fits of another prompt version for active services whose rules do not disqualify, of prospects, with no fit job queued or leased; with their rule score. */
function oldPromptFits(
  db: DbOrTx,
  promptVersion: string,
  only?: { companyId: string; serviceIds: string[] },
) {
  return db
    .select({
      companyId: fits.companyId,
      serviceId: fits.serviceId,
      score: sql<number>`coalesce(${ruleResults.score}, 0)`,
    })
    .from(fits)
    .innerJoin(companies, eq(companies.id, fits.companyId))
    .innerJoin(leads, eq(leads.companyId, fits.companyId))
    .innerJoin(services, eq(services.id, fits.serviceId))
    .leftJoin(
      ruleResults,
      and(eq(ruleResults.companyId, fits.companyId), eq(ruleResults.serviceId, fits.serviceId)),
    )
    .where(
      and(
        only ? eq(fits.companyId, only.companyId) : undefined,
        only ? inArray(fits.serviceId, only.serviceIds) : undefined,
        isNull(fits.supersededAt),
        ne(fits.promptVersion, promptVersion),
        eq(services.active, true),
        sql`${ruleResults.disqualified} IS NOT TRUE`,
        isProspect,
        sql`NOT EXISTS (
          SELECT 1 FROM ${jobs}
          WHERE ${jobs.idempotencyKey} = 'fit:' || ${fits.companyId} || ':' || ${fits.serviceId}
            AND ${jobs.status} IN ('queued', 'leased')
        )`,
      ),
    )
    .orderBy(asc(companies.domain), asc(fits.serviceId));
}

/** Queues fit jobs for one company's services, locking their fit jobs before the company row; skips a service whose fit job is leased or whose fit no longer qualifies. */
async function refitCompany(
  tx: Tx,
  companyId: string,
  serviceIds: string[],
  promptVersion: string,
  now: Date,
): Promise<number> {
  const leased = await lockFitJobs(tx, companyId, serviceIds);
  await lockCompany(tx, companyId);
  const still = await oldPromptFits(tx, promptVersion, { companyId, serviceIds });
  const firstPass = await inFirstPass(tx, companyId);
  let created = 0;
  for (const fit of still) {
    if (leased.has(fit.serviceId)) continue;
    const queued = await enqueueFit(tx, companyId, fit.serviceId, now, {
      priority: firstPass ? HIGH_PRIORITY : fit.score,
      expedite: false,
      trigger: "prompt_changed",
    });
    if (queued.created) created++;
  }
  return created;
}

/** Queues a fit job for up to `limit` current fits made with another prompt version, in domain order, one transaction per company; returns the jobs created. */
export async function refitOldPromptFits(
  db: Db,
  promptVersion: string,
  now: Date,
  limit = 200,
): Promise<number> {
  const due = await oldPromptFits(db, promptVersion).limit(limit);
  const byCompany = new Map<string, string[]>();
  for (const fit of due) {
    byCompany.set(fit.companyId, [...(byCompany.get(fit.companyId) ?? []), fit.serviceId]);
  }
  let created = 0;
  for (const [companyId, serviceIds] of byCompany) {
    created += await db.transaction((tx) =>
      refitCompany(tx, companyId, serviceIds, promptVersion, now),
    );
  }
  return created;
}
