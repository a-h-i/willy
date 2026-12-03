import { type SQL, sql } from "drizzle-orm";
import { latestResetCte } from "./period";

/** CTEs ending in `outcome`: one row per lead whose entry (latest contact since its latest reset, else first move past contacted) is at or after `since`. */
export function contactCtes(since: SQL): SQL {
  return sql`${latestResetCte},
    since_reset as (
      select t.id, t.company_id, t.to_status, t.at
      from lead_transitions t
      left join latest_reset r on r.company_id = t.company_id
      where t.at > coalesce(r.reset_at, '-infinity')
    ),
    latest_contact as (
      select distinct on (company_id) company_id, id as contact_id, at as entry_at
      from since_reset
      where to_status = 'contacted'
      order by company_id, at desc, id desc
    ),
    entry as (
      select company_id, contact_id, entry_at from latest_contact
      union all
      select company_id, null::uuid, min(at)
      from since_reset
      where to_status in ('replied', 'talking', 'won')
        and company_id not in (select company_id from latest_contact)
      group by company_id
    ),
    latest_won as (
      select distinct on (company_id) company_id, id as won_id
      from since_reset
      where to_status = 'won'
      order by company_id, at desc, id desc
    ),
    outcome as (
      select e.company_id, e.contact_id, e.entry_at, l.status,
        coalesce(bool_or(t.to_status in ('replied', 'talking', 'won') and t.at >= e.entry_at), false) as replied,
        coalesce(bool_or(t.to_status in ('talking', 'won') and t.at >= e.entry_at), false) as talking,
        min(t.at) filter (where t.to_status in ('contacted', 'replied', 'talking')) as first_contact_at,
        case when l.status = 'won' then w.won_id end as won_id
      from entry e
      join leads l on l.company_id = e.company_id
      join since_reset t on t.company_id = e.company_id
      left join latest_won w on w.company_id = e.company_id
      where e.entry_at >= ${since}
      group by e.company_id, e.contact_id, e.entry_at, l.status, w.won_id
    )`;
}
