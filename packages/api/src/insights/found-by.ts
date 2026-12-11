import type { FoundByRow, InsightsPeriod } from "@willy/shared";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/queue";
import { latestResetCte, M4_UPGRADE_AT, periodSince } from "./period";

type Row = {
  pipeline_id: string;
  name: string;
  admitted: number;
  ready: number;
  contacted: number;
  in_talks: number;
  won: number;
  to_ready_days: number | null;
  to_ready_of: number;
  to_close_days: number | null;
  to_close_of: number;
};

/** The funnel of leads first seen in the period, one row per pipeline that found any of them, followed to `now`. */
export async function readFoundBy(
  db: DbOrTx,
  period: InsightsPeriod,
  now: Date,
): Promise<FoundByRow[]> {
  const rows = await db.execute<Row>(sql`
    with ${latestResetCte},
    cohort as (
      select l.company_id, l.status, a.admitted_at
      from (
        select company_id, min(at) as admitted_at
        from lead_transitions
        where to_status = 'new'
        group by company_id
      ) a
      join leads l on l.company_id = a.company_id
      where a.admitted_at >= ${periodSince(period, now)}
    ),
    per_lead as (
      select c.company_id, c.status, c.admitted_at,
        min(t.at) filter (where t.to_status = 'ready' and not t.reset) as first_ready_at,
        bool_or(t.to_status in ('ready', 'contacted', 'replied', 'talking', 'won')) as r_ready,
        bool_or(t.to_status in ('contacted', 'replied', 'talking', 'won') and t.at > coalesce(r.reset_at, '-infinity')) as r_contacted,
        bool_or(t.to_status in ('replied', 'talking', 'won') and t.at > coalesce(r.reset_at, '-infinity')) as r_talks,
        min(t.at) filter (where t.to_status in ('contacted', 'replied', 'talking') and t.at > coalesce(r.reset_at, '-infinity')) as first_contact_at,
        max(t.at) filter (where t.to_status = c.status) as status_entered_at
      from cohort c
      join lead_transitions t on t.company_id = c.company_id
      left join latest_reset r on r.company_id = c.company_id
      group by c.company_id, c.status, c.admitted_at
    ),
    measured as (
      select company_id, status, r_ready, r_contacted, r_talks,
        case when admitted_at >= ${M4_UPGRADE_AT.toISOString()}::timestamptz
          then extract(epoch from first_ready_at - admitted_at) / 86400 end as to_ready,
        case when status in ('won', 'lost')
          then extract(epoch from status_entered_at - first_contact_at) / 86400 end as to_close
      from per_lead
    )
    select p.id as pipeline_id, p.name,
      count(*)::int as admitted,
      (count(*) filter (where m.r_ready))::int as ready,
      (count(*) filter (where m.r_contacted))::int as contacted,
      (count(*) filter (where m.r_talks))::int as in_talks,
      (count(*) filter (where m.status = 'won'))::int as won,
      (percentile_cont(0.5) within group (order by m.to_ready))::float8 as to_ready_days,
      count(m.to_ready)::int as to_ready_of,
      (percentile_cont(0.5) within group (order by m.to_close))::float8 as to_close_days,
      count(m.to_close)::int as to_close_of
    from measured m
    join company_sightings cs on cs.company_id = m.company_id
    join pipelines p on p.id = cs.pipeline_id
    group by p.id, p.name
    order by admitted desc, p.name asc
  `);
  return rows.map((r) => ({
    pipelineId: r.pipeline_id,
    name: r.name,
    admitted: r.admitted,
    ready: r.ready,
    contacted: r.contacted,
    inTalks: r.in_talks,
    won: r.won,
    toReady: { days: r.to_ready_days, of: r.to_ready_of },
    toClose: { days: r.to_close_days, of: r.to_close_of },
  }));
}
