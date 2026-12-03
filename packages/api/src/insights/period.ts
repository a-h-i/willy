import type { InsightsPeriod } from "@willy/shared";
import { type SQL, sql } from "drizzle-orm";

/** The instant the M4 upgrade moved every earlier qualified lead to `ready`. */
export const M4_UPGRADE_AT = new Date("2026-12-01T23:52:32.555Z");

const INTERVALS: Record<Exclude<InsightsPeriod, "all">, SQL> = {
  "30d": sql`interval '30 days'`,
  "90d": sql`interval '90 days'`,
  "12m": sql`interval '12 months'`,
};

/** The period's first instant as a `timestamptz`, counted back from `now` in UTC whatever the session time zone. */
export function periodSince(period: InsightsPeriod, now: Date): SQL {
  if (period === "all") return sql`'-infinity'::timestamptz`;
  return sql`((${now.toISOString()}::timestamptz at time zone 'UTC' - ${INTERVALS[period]}) at time zone 'UTC')`;
}

/** CTE `latest_reset(company_id, reset_at)`: each reset lead's latest reset transition. */
export const latestResetCte: SQL = sql`latest_reset as (
  select company_id, max(at) as reset_at
  from lead_transitions
  where reset
  group by company_id
)`;
