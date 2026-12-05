import { FACTS_NODES, type PipelinePage } from "@willy/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { coreKindsFound } from "../flows/facts";
import type { DbOrTx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";
import { cursorDatetime, decodeCursor, takePage } from "../pagination";
import { enrichActive, evidenceActive } from "../qualify/sweep";

export type PipelineState = "active" | "all";

const PipelineShape = z.tuple([cursorDatetime, z.uuid()]);

const factsNodes = sql.join(
  FACTS_NODES.map((n) => sql`${n}`),
  sql`, `,
);

/** The window over which finished jobs measure throughput. */
const THROUGHPUT_WINDOW_S = 900;

interface PipelineRow extends Record<string, unknown> {
  fitting: number;
  active_runs: number;
  run_id: string | null;
  source: string;
  started_at: string;
  admitted: number;
  enriching: number;
  fitted: number;
  ready: number;
  eta_seconds: number | null;
}

/** Source runs that created companies, the newest first, with their stages, ETA and the totals. */
export async function listPipelines(
  db: DbOrTx,
  q: { state: PipelineState; cursor?: string; limit: number },
  now: Date,
): Promise<PipelinePage> {
  const kind = `pipelines.${q.state}`;
  const after = q.cursor
    ? (() => {
        const [at, id] = decodeCursor(kind, q.cursor, PipelineShape);
        return sql`and (r.started_at, r.id) < (${at}::timestamptz, ${id}::uuid)`;
      })()
    : sql``;
  const since = new Date(now.getTime() - THROUGHPUT_WINDOW_S * 1000).toISOString();
  const rows = await db.execute<PipelineRow>(sql`
    with member as (
      select c.source_run_id as run_id, c.id, c.domain,
        (${enrichActive(sql`c.id`, now)} or ${evidenceActive(sql`c.id`, now)}) as enriching,
        leads.status <> 'new' as ready,
        not ${isProspect} or leads.rules_evaluated_at is not null and not exists (
          select 1 from rule_results rr
          join services s on s.id = rr.service_id
          where rr.company_id = c.id and rr.passed and not rr.disqualified and s.active
            and not exists (
              select 1 from fits f
              where f.company_id = rr.company_id and f.service_id = rr.service_id
                and f.superseded_at is null and f.stale_at is null
            )
        ) as fits_done
      from companies c
      join leads on leads.company_id = c.id
      where c.source_run_id is not null
    ), run as (
      select m.run_id as id,
        count(*)::int as admitted,
        count(*) filter (where m.enriching)::int as enriching,
        count(*) filter (where not m.enriching and m.fits_done)::int as fitted,
        count(*) filter (where m.ready)::int as ready
      from member m
      group by m.run_id
    ), finished as (
      select count(*) filter (where starts_with(j.type, 'enrich_'))::int as enrich,
        count(*) filter (where j.flow_node in (${factsNodes}))::int as facts,
        count(*) filter (where j.type = 'qualify_fit')::int as fit
      from jobs j
      where j.status in ('done', 'failed') and j.updated_at > ${since}::timestamptz
    ), page as (
      select r.id, r.started_at, s.name as source, run.admitted, run.enriching, run.fitted, run.ready
      from run
      join source_runs r on r.id = run.id
      join sources s on s.id = r.source_id
      where (${q.state === "all"}::boolean or run.enriching > 0 or run.fitted < run.admitted) ${after}
      order by r.started_at desc, r.id desc
      limit ${q.limit + 1}
    )
    select
      (select count(*) from leads where status = 'new' and status_reason is null)::int as fitting,
      (select count(*) from run where enriching > 0 or fitted < admitted)::int as active_runs,
      p.id as run_id, p.source, p.admitted, p.enriching, p.fitted, p.ready,
      to_char(p.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as started_at,
      case
        when (a.enrich > 0 and f.enrich = 0) or (a.facts > 0 and f.facts = 0)
          or (a.fit > 0 and f.fit = 0) then null
        else round(
          coalesce(a.enrich * ${THROUGHPUT_WINDOW_S}::float8 / nullif(f.enrich, 0), 0)
          + coalesce(a.facts * ${THROUGHPUT_WINDOW_S}::float8 / nullif(f.facts, 0), 0)
          + coalesce(a.fit * ${THROUGHPUT_WINDOW_S}::float8 / nullif(f.fit, 0), 0)
        )::int
      end as eta_seconds
    from finished f
    left join page p on true
    left join lateral (
      select count(*) filter (where starts_with(j.type, 'enrich_'))::int as enrich,
        count(*) filter (where j.flow_node in (${factsNodes})
          and (j.status = 'leased' or not ${coreKindsFound(sql`m.id`)}))::int as facts,
        count(*) filter (where j.type = 'qualify_fit')::int as fit
      from member m
      join jobs j on j.status in ('queued', 'leased')
        and ((starts_with(j.type, 'enrich_') and j.payload->>'domain' = m.domain)
          or (j.flow_node in (${factsNodes}) and j.company_id = m.id)
          or (j.type = 'qualify_fit' and j.payload->>'companyId' = m.id::text))
      where m.run_id = p.id
    ) a on true
    order by p.started_at desc nulls last, p.id desc
  `);
  const runs = rows.filter((r): r is PipelineRow & { run_id: string } => r.run_id !== null);
  const { items, nextCursor } = takePage(runs, q.limit, kind, (r) => [r.started_at, r.run_id]);
  return {
    items: items.map((r) => ({
      runId: r.run_id,
      source: r.source,
      startedAt: r.started_at,
      stages: {
        admitted: r.admitted,
        enriching: r.enriching,
        settled: r.admitted - r.enriching,
        fitted: r.fitted,
        ready: r.ready,
      },
      etaSeconds: r.eta_seconds,
    })),
    nextCursor,
    totals: { fitting: rows[0]?.fitting ?? 0, activeRuns: rows[0]?.active_runs ?? 0 },
  };
}
