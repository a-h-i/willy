import { FACTS_NODES, type QueueStage, type QueueStages } from "@willy/shared";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/queue";

type StageName = keyof QueueStages["stages"];

interface StageRow extends Record<string, unknown> {
  stage: StageName;
  waiting: number;
  running: number;
  oldest: string | null;
  groups: QueueStage["groups"];
}

interface ReadyRow extends Record<string, unknown> {
  ready: number;
}

interface BacklogRow extends Record<string, unknown> {
  waiting: number;
  oldest: string | null;
}

const factsNodes = sql.join(
  FACTS_NODES.map((n) => sql`${n}`),
  sql`, `,
);

/** The queued and leased jobs of the ingest, enrich (embeddings, facts steps, research and traits included) and fit stages, and the leads ready for review. */
export async function queueStages(db: DbOrTx): Promise<QueueStages> {
  const rows = await db.execute<StageRow>(sql`
    with live as (
      select case when j.type = 'source_run' then 'ingest'
                  when j.type = 'qualify_fit' then 'fit' else 'enrich' end as stage,
        case when j.type = 'source_run' then j.payload->>'sourceId'
             when j.type = 'qualify_fit' then j.payload->>'serviceId' else j.type end as key,
        case when j.type = 'qualify_fit' then j.payload->'service'->>'name'
             else j.type end as label,
        j.status, greatest(j.run_after, j.created_at) as since
      from jobs j
      where j.status in ('queued', 'leased')
        and (j.type in ('source_run', 'qualify_fit', 'embed_texts', 'research', 'traits')
          or starts_with(j.type, 'enrich_')
          or j.flow_node in (${factsNodes}))
    ), grouped as (
      select l.stage, l.key,
        case when l.stage = 'ingest' then coalesce(min(s.name), l.key)
             when l.stage = 'enrich' then case l.key
               when 'enrich_dns' then 'DNS'
               when 'enrich_http' then 'HTTP'
               when 'enrich_subdomains' then 'Subdomains'
               when 'enrich_pages' then 'Pages'
               when 'enrich_jobs' then 'Job posts'
               when 'enrich_github' then 'GitHub'
               when 'enrich_status' then 'Status page'
               when 'embed_texts' then 'Embeddings'
               when 'wikidata_lookup' then 'Wikidata'
               when 'web_search' then 'Web search'
               when 'llm_extract' then 'Facts model'
               when 'research' then 'Research'
               when 'traits' then 'Traits'
               else l.key end
             else min(l.label) end as label,
        count(*) filter (where l.status = 'queued')::int as waiting,
        count(*) filter (where l.status = 'leased')::int as running,
        min(l.since) filter (where l.status = 'queued') as oldest
      from live l
      left join sources s on l.stage = 'ingest' and s.id::text = l.key
      group by l.stage, l.key
    )
    select g.stage,
      sum(g.waiting)::int as waiting,
      sum(g.running)::int as running,
      to_char(min(g.oldest) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as oldest,
      json_agg(json_build_object('key', g.key, 'label', g.label, 'waiting', g.waiting,
        'running', g.running) order by g.waiting desc, g.label, g.key) as groups
    from grouped g
    group by g.stage
  `);
  const [ready] = await db.execute<ReadyRow>(
    sql`select count(*)::int as ready from leads where status = 'ready'`,
  );
  const [backlog] = await db.execute<BacklogRow>(sql`
    select count(*)::int as waiting,
      to_char(min(requested_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as oldest
    from reevaluations where done < requested
  `);
  const stage = (name: StageName): QueueStage => {
    const row = rows.find((r) => r.stage === name);
    return {
      waiting: row?.waiting ?? 0,
      running: row?.running ?? 0,
      oldestWaitingSince: row?.oldest ?? null,
      groups: row?.groups ?? [],
    };
  };
  return {
    stages: { ingest: stage("ingest"), enrich: stage("enrich"), fit: stage("fit") },
    ready: ready?.ready ?? 0,
    reevaluation: { waiting: backlog?.waiting ?? 0, oldestWaitingSince: backlog?.oldest ?? null },
  };
}
