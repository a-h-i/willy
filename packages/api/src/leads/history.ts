import type { LeadStatus, LifecycleSegment, Transition, TransitionPage } from "@willy/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "../jobs/queue";
import { cursorDatetime, decodeCursor, takePage } from "../pagination";

const TRANSITIONS = "lead.transitions";
const TransitionShape = z.tuple([cursorDatetime, z.uuid()]);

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

type TransitionRow = {
  id: string;
  from_status: LeadStatus | null;
  to_status: LeadStatus;
  actor: Transition["actor"];
  reason: string | null;
  verdict: Transition["verdict"];
  services: Transition["services"];
  at: string;
  by: Transition["by"];
};

/** A lead's status history, newest first, each row with its services and the user who made it. */
export async function listTransitions(
  db: DbOrTx,
  companyId: string,
  q: { cursor?: string; limit: number },
): Promise<TransitionPage> {
  const after = q.cursor
    ? (() => {
        const [at, id] = decodeCursor(TRANSITIONS, q.cursor, TransitionShape);
        return sql`and (t.at, t.id) < (${at}::timestamptz, ${id}::uuid)`;
      })()
    : sql``;
  const rows = await db.execute<TransitionRow>(sql`
    select t.id, t.from_status, t.to_status, t.actor, t.reason, t.verdict,
      to_char(t.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at,
      coalesce(
        (select json_agg(json_build_object('slug', s.slug, 'name', lts.service_name) order by lts.service_name)
         from lead_transition_services lts
         left join services s on s.id = lts.service_id
         where lts.transition_id = t.id),
        '[]'::json
      ) as services,
      case when u.id is null then null else json_build_object('id', u.id, 'name', u.name) end as by
    from lead_transitions t
    left join users u on u.id = t.user_id
    where t.company_id = ${companyId} ${after}
    order by t.at desc, t.id desc
    limit ${q.limit + 1}
  `);
  const { items, nextCursor } = takePage([...rows], q.limit, TRANSITIONS, (r) => [r.at, r.id]);
  return {
    items: items.map((r) => ({
      id: r.id,
      from: r.from_status,
      to: r.to_status,
      actor: r.actor,
      reason: r.reason,
      verdict: r.verdict,
      services: r.services,
      at: r.at,
      by: r.by,
    })),
    nextCursor,
  };
}
