import { type Logger, silentLogger } from "@willy/shared/log";
import { asc, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { companies, ruleResults, services, signals } from "../db/schema";
import { type IssueRecorder, noIssues, recordSweepFailure } from "../issues/record";
import { type AfterCommit, type ApplyContext, runAfterCommit } from "../jobs/after-commit";
import { PASS_STEPS, reevaluateCompany } from "../reevaluation/pass";

/** Re-evaluates companies with signals whose rule results don't match the services' current rules versions, one transaction each under the company lock; returns how many were evaluated. */
export async function sweepRules(
  db: Db,
  now: Date,
  issues: IssueRecorder = noIssues,
  limit = 200,
  logger: Logger = silentLogger,
): Promise<number> {
  const due = await db
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(
      sql`EXISTS (SELECT 1 FROM ${signals} WHERE ${signals.companyId} = ${companies.id})
        AND (
          EXISTS (
            SELECT 1 FROM ${services}
            WHERE ${services.active} AND NOT EXISTS (
              SELECT 1 FROM ${ruleResults}
              WHERE ${ruleResults.companyId} = ${companies.id}
                AND ${ruleResults.serviceId} = ${services.id}
                AND ${ruleResults.rulesUpdatedAt} = ${services.rulesUpdatedAt}
            )
          )
          OR EXISTS (
            SELECT 1 FROM ${ruleResults} JOIN ${services} ON ${services.id} = ${ruleResults.serviceId}
            WHERE ${ruleResults.companyId} = ${companies.id} AND NOT ${services.active}
          )
        )`,
    )
    .orderBy(asc(companies.domain))
    .limit(limit);
  let evaluated = 0;
  for (const company of due) {
    const committed: AfterCommit[] = [];
    const ctx: ApplyContext = {
      logger,
      issues,
      afterCommit: (fn) => committed.push(fn),
    };
    try {
      const ran = await db.transaction(async (tx) => {
        if (!(await lockCompany(tx, company.id))) return false;
        await reevaluateCompany(tx, company.id, now, ctx, PASS_STEPS, { markFits: true });
        return true;
      });
      if (!ran) continue;
      evaluated++;
      await runAfterCommit(committed, logger, db);
    } catch (err) {
      await recordSweepFailure(issues, "sweep:rules", company.domain, err);
    }
  }
  return evaluated;
}
