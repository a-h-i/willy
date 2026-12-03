import {
  FEATURE_MIN_LEADS,
  type InsightsPeriod,
  MIN_SAMPLE,
  type SignalsSection,
} from "@willy/shared";
import { type SQL, sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/queue";
import { contactCtes } from "./contacts";
import { FACT_KIND_TYPES, FEATURE_SQL } from "./features";
import { periodSince } from "./period";

const featureCase: SQL = sql`case s.type ${sql.join(
  Object.entries(FEATURE_SQL)
    .filter((entry): entry is [string, SQL] => entry[1] !== null)
    .map(([type, feature]) => sql`when ${sql.raw(`'${type}'`)} then ${feature}`),
  sql` `,
)} end`;

const factKinds: SQL = sql.join(
  FACT_KIND_TYPES.map((type) => sql.raw(`'${type}'`)),
  sql`, `,
);

/** Signals of contacted leads that entered in the period, pitched `serviceId` at their latest contact when given: one row per feature they had at contact, with reply and win rates against base leads without it. */
export async function readSignals(
  db: DbOrTx,
  period: InsightsPeriod,
  serviceId: string | null,
  now: Date,
): Promise<SignalsSection> {
  const service = sql`${serviceId}::uuid`;
  const [section] = await db.execute<SignalsSection>(sql`
    with ${contactCtes(periodSince(period, now))},
    base as (
      select o.company_id, o.entry_at, o.replied,
        case when ${service} is null then o.status = 'won'
          else exists (
            select 1 from lead_transition_services w
            where w.transition_id = o.won_id and w.service_id = ${service}
          ) end as won
      from outcome o
      where o.contact_id is not null
        and (${service} is null or exists (
          select 1 from lead_transition_services p
          where p.transition_id = o.contact_id and p.service_id = ${service}
        ))
    ),
    evidence as (
      select distinct b.company_id, f.feature
      from base b
      join signals s on s.company_id = b.company_id
      cross join lateral (
        select ${featureCase} where s.type <> 'job_post'
        union all
        select 'job:' || lower(trim(k)) from jsonb_array_elements_text(s.value->'keywords') k
        where s.type = 'job_post'
      ) f(feature)
      where f.feature is not null
        and (
          exists (
            select 1 from signal_first_seen fs
            where fs.company_id = s.company_id and fs.key = s.key and fs.first_seen_at <= b.entry_at
          )
          or (s.type in (${factKinds}) and exists (
            select 1 from signal_first_seen fs
            where fs.company_id = s.company_id
              and starts_with(fs.key, s.type || ':')
              and fs.first_seen_at <= b.entry_at
          ))
        )
    ),
    with_evidence as (
      select b.* from base b
      where exists (select 1 from evidence e where e.company_id = b.company_id)
    ),
    totals as (
      select count(*)::int as n,
        (count(*) filter (where replied))::int as replied,
        (count(*) filter (where won))::int as won
      from with_evidence
    ),
    feature_rows as (
      select e.feature, count(*)::int as leads,
        (count(*) filter (where b.replied))::int as replied,
        (count(*) filter (where b.won))::int as won
      from evidence e
      join with_evidence b on b.company_id = e.company_id
      group by e.feature
      having count(*) >= ${FEATURE_MIN_LEADS}
    ),
    rated as (
      select f.feature, f.leads, f.replied, f.won,
        t.n - f.leads as leads_without,
        t.replied - f.replied as replied_without,
        t.won - f.won as won_without,
        case when t.n > f.leads then
          (100.0 * f.replied / f.leads - 100.0 * (t.replied - f.replied) / (t.n - f.leads))::float8
        end as reply_delta,
        case when t.n > f.leads then
          (100.0 * f.won / f.leads - 100.0 * (t.won - f.won) / (t.n - f.leads))::float8
        end as win_delta,
        f.leads >= ${MIN_SAMPLE} and t.n - f.leads >= ${MIN_SAMPLE} as comparable
      from feature_rows f
      cross join totals t
    )
    select
      coalesce(
        json_agg(
          json_build_object(
            'feature', r.feature, 'leads', r.leads, 'replied', r.replied, 'won', r.won,
            'leadsWithout', r.leads_without, 'repliedWithout', r.replied_without,
            'wonWithout', r.won_without, 'replyDeltaPts', r.reply_delta, 'winDeltaPts', r.win_delta
          )
          order by r.comparable desc,
            case when r.comparable then abs(r.reply_delta) else r.leads end desc,
            r.feature asc
        ) filter (where r.feature is not null),
        '[]'::json
      ) as "rows",
      t.n as "base",
      (select count(*)::int from base) - t.n as "withoutEvidence"
    from totals t
    left join rated r on true
    group by t.n
  `);
  if (!section) throw new Error("signals section not read");
  return section;
}
