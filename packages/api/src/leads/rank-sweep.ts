import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, leads } from "../db/schema";
import { type IssueRecorder, noIssues, recordSweepFailure } from "../issues/record";
import { getRankEpoch } from "../settings/repo";
import { refreshLead } from "./refresh";

const SCORED_STALE_MS = 86_400_000;

/** Refreshes leads never ranked, ranked before the rank epoch, or scored and ranked over a day ago, one transaction each in domain order; returns how many were refreshed. */
export async function sweepLeadRanks(
  db: Db,
  now: Date,
  issues: IssueRecorder = noIssues,
  limit = 200,
): Promise<number> {
  const epoch = await getRankEpoch(db);
  const staleBefore = new Date(now.getTime() - SCORED_STALE_MS).toISOString();
  const due = await db
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .innerJoin(leads, eq(leads.companyId, companies.id))
    .where(
      sql`${leads.rankedAt} IS NULL
        OR ${leads.rankedAt} < ${epoch?.toISOString() ?? null}::timestamptz
        OR (${leads.score} IS NOT NULL AND ${leads.rankedAt} < ${staleBefore}::timestamptz)`,
    )
    .orderBy(asc(companies.domain))
    .limit(limit);
  let refreshed = 0;
  for (const company of due) {
    try {
      const done = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, company.id))
          .for("update");
        if (!locked) return false;
        await refreshLead(tx, company.id, now);
        return true;
      });
      if (done) refreshed++;
    } catch (err) {
      await recordSweepFailure(issues, "sweep:rank", company.domain, err);
    }
  }
  return refreshed;
}
