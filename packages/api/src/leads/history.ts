import type { LeadStatus, LifecycleSegment } from "@willy/shared";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/queue";

/** One segment per state the lead has been in, in order of first arrival, with the whole days spent there over all visits; the last interval ends at `now`. */
export async function lifecycleSegments(
  db: DbOrTx,
  companyId: string,
  now: Date,
): Promise<LifecycleSegment[]> {
  const rows = await db.execute<{ status: LeadStatus; days: number; is_current: boolean }>(sql`
    with spans as (
      select to_status, at, id, lead(at) over (order by at, id) as until
      from lead_transitions
      where company_id = ${companyId}
    )
    select to_status as status,
      floor(sum(greatest(0, extract(epoch from (coalesce(until, ${now.toISOString()}::timestamptz) - at)))) / 86400)::int as days,
      bool_or(to_status = (select status from leads where company_id = ${companyId})) as is_current
    from spans
    group by to_status
    order by min(at), min(id::text)
  `);
  return rows.map((r) => ({ status: r.status, days: r.days, current: r.is_current }));
}
