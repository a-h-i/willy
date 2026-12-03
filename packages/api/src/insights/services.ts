import type { InsightsPeriod, ServicesSection } from "@willy/shared";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/queue";
import { contactCtes } from "./contacts";
import { M4_UPGRADE_AT, periodSince } from "./period";

/** The Services funnel of leads that entered in the period, one row per service pitched, won or made ready with, followed to `now`. */
export async function readServices(
  db: DbOrTx,
  period: InsightsPeriod,
  now: Date,
): Promise<ServicesSection> {
  const since = periodSince(period, now);
  const [section] = await db.execute<ServicesSection>(sql`
    with ${contactCtes(since)},
    first_ready as (
      select distinct on (company_id) company_id, id, at
      from lead_transitions
      where to_status = 'ready' and not reset
      order by company_id, at, id
    ),
    admitted as (
      select company_id, min(at) as admitted_at
      from lead_transitions
      where to_status = 'new'
      group by company_id
    ),
    closed as (
      select o.company_id, extract(epoch from max(t.at) - o.first_contact_at) / 86400 as to_close
      from outcome o
      join lead_transitions t on t.company_id = o.company_id and t.to_status = o.status
      where o.status in ('won', 'lost')
      group by o.company_id, o.first_contact_at
    ),
    service_events as (
      select o.company_id, p.service_id, p.service_name, 'contacted' as kind
      from outcome o
      join lead_transition_services p on p.transition_id = o.contact_id
      union all
      select o.company_id, w.service_id, w.service_name, 'won'
      from outcome o
      join lead_transition_services w on w.transition_id = o.won_id
      union all
      select f.company_id, s.service_id, s.service_name, 'ready'
      from first_ready f
      join admitted a on a.company_id = f.company_id
      join lead_transition_services s on s.transition_id = f.id
      where f.at >= ${since} and a.admitted_at >= ${M4_UPGRADE_AT.toISOString()}::timestamptz
    ),
    per_lead as (
      select service_id, company_id, max(service_name) as service_name,
        bool_or(kind = 'ready') as ready,
        bool_or(kind = 'contacted') as pitched,
        bool_or(kind = 'won') as won
      from service_events
      group by service_id, company_id
    ),
    service_rows as (
      select p.service_id, sv.slug, coalesce(sv.name, max(p.service_name)) as name,
        (count(*) filter (where p.ready))::int as ready,
        (count(*) filter (where p.pitched))::int as contacted,
        (count(*) filter (where p.pitched and o.replied))::int as replied,
        (count(*) filter (where p.pitched and o.talking))::int as talking,
        (count(*) filter (where p.won))::int as won,
        (count(*) filter (where p.won and p.pitched))::int as won_pitched,
        (count(*) filter (where p.pitched and o.status = 'lost'))::int as lost,
        (percentile_cont(0.5) within group (order by c.to_close) filter (where p.pitched))::float8 as to_close_days,
        (count(c.to_close) filter (where p.pitched))::int as to_close_of
      from per_lead p
      left join outcome o on o.company_id = p.company_id
      left join closed c on c.company_id = p.company_id
      left join services sv on sv.id = p.service_id
      group by p.service_id, sv.slug, sv.name
    ),
    pitched_band as (
      select p.service_id, p.won,
        case when f.score < 60 then 'under_60' when f.score < 80 then '60_79' else '80_plus' end as band
      from per_lead p
      join outcome o on o.company_id = p.company_id
      cross join lateral (
        select score from fits
        where company_id = p.company_id and service_id = p.service_id and created_at <= o.entry_at
        order by seq desc limit 1
      ) f
      where p.pitched
    ),
    band_counts as (
      select r.service_id, b.band, b.ord,
        (count(pb.band))::int as contacted,
        (count(pb.band) filter (where pb.won))::int as won
      from (select distinct service_id from per_lead) r
      cross join (values ('under_60', 1), ('60_79', 2), ('80_plus', 3)) as b(band, ord)
      left join pitched_band pb on pb.service_id = r.service_id and pb.band = b.band
      group by r.service_id, b.band, b.ord
    ),
    fit_bands as (
      select service_id,
        json_agg(json_build_object('band', band, 'contacted', contacted, 'won', won) order by ord) as bands
      from band_counts
      group by service_id
    ),
    unlisted as (
      select count(*)::int as won
      from outcome o
      where o.won_id is not null
        and not exists (select 1 from lead_transition_services w where w.transition_id = o.won_id)
    )
    select
      coalesce(
        json_agg(
          json_build_object(
            'serviceId', r.service_id, 'slug', r.slug, 'name', r.name,
            'ready', r.ready, 'contacted', r.contacted, 'replied', r.replied, 'talking', r.talking,
            'won', r.won, 'wonPitched', r.won_pitched, 'lost', r.lost,
            'toClose', json_build_object('days', r.to_close_days, 'of', r.to_close_of),
            'fitBands', fb.bands
          )
          order by r.contacted desc, r.name asc
        ) filter (where r.service_id is not null),
        '[]'::json
      ) as "rows",
      u.won as "unlistedWon"
    from unlisted u
    left join service_rows r on true
    left join fit_bands fb on fb.service_id = r.service_id
    group by u.won
  `);
  if (!section) throw new Error("services section not read");
  return section;
}
