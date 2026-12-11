import type {
  EntityRef,
  PipelineCounts,
  PipelineDoc,
  PipelineRunsPage,
  PipelineRunsQuery,
  RunDetail,
  RunEvidence,
  RunNodeView,
  RunView,
} from "@willy/shared/engine";
import { and, desc, eq, inArray, lte, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { Db } from "../db/client";
import {
  companies,
  evidence,
  jobs,
  pipelines,
  pipelineVersions,
  runNodes,
  runs,
  users,
} from "../db/schema";
import { waitReason } from "../jobs/offers";
import { cursorDatetime, decodeCursor, takePage } from "../pagination";

const iso = (date: Date | null) => date?.toISOString() ?? null;

/** Why a held node waits. */
const HELD_REASON = "waiting for a person";

/** True for a held node of a running run; reads `run_nodes` and `runs`. */
const nodeHeld = sql`(${runNodes.state} = 'held' AND ${runs.state} = 'running')`;

/** True for a run node whose job a worker holds; reads `run_nodes` and `jobs`. */
const nodeRunning = sql`(${runNodes.state} = 'queued' AND coalesce(${jobs.status} = 'leased', false))`;

/** The node ids of a graph in flow order: each node after its predecessors, ties by id. */
function flowOrder(doc: PipelineDoc): string[] {
  const waitingFor = new Map(doc.nodes.map((n) => [n.id, 0]));
  const successors = new Map<string, string[]>();
  for (const { from, to } of doc.edges) {
    waitingFor.set(to.node, (waitingFor.get(to.node) ?? 0) + 1);
    successors.set(from.node, [...(successors.get(from.node) ?? []), to.node]);
  }
  const ready = [...waitingFor].filter(([, n]) => n === 0).map(([id]) => id);
  const order: string[] = [];
  for (ready.sort(); ready.length > 0; ready.sort()) {
    const id = ready.shift() ?? "";
    order.push(id);
    for (const next of successors.get(id) ?? []) {
      const left = (waitingFor.get(next) ?? 1) - 1;
      waitingFor.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  return order;
}

/** The question a node of the graph asks in its config, if it has one. */
function questionOf(doc: PipelineDoc | undefined, nodeId: string): string | null {
  const config = doc?.nodes.find((n) => n.id === nodeId)?.config;
  const question =
    config && typeof config === "object" && !Array.isArray(config) ? config.question : undefined;
  return typeof question === "string" ? question : null;
}

/** Which runs `viewRuns` reads: a condition on `runs`, newest first, at most `limit`. */
interface Selection {
  where: SQL | undefined;
  limit: number;
}

/** The selected runs, newest first, with their nodes in flow order; `waiting` and `queued` are derived from the queued jobs and the live sessions. */
async function viewRuns(db: Db, now: Date, { where, limit }: Selection): Promise<RunView[]> {
  const starter = alias(pipelines, "starter");
  const runRows = await db
    .select({
      id: runs.id,
      pipelineId: runs.pipelineId,
      pipelineName: pipelines.name,
      versionId: runs.versionId,
      version: pipelineVersions.version,
      trigger: sql<RunView["trigger"]>`${runs.trigger}->>'kind'`,
      starterId: starter.id,
      starterName: starter.name,
      entityId: runs.entityId,
      entityName: companies.name,
      state: runs.state,
      reason: runs.reason,
      createdAt: runs.createdAt,
      finishedAt: runs.finishedAt,
    })
    .from(runs)
    .innerJoin(pipelines, eq(pipelines.id, runs.pipelineId))
    .innerJoin(pipelineVersions, eq(pipelineVersions.id, runs.versionId))
    .leftJoin(companies, and(eq(companies.id, runs.entityId), eq(runs.entityType, "company")))
    .leftJoin(starter, sql`${starter.id}::text = ${runs.trigger}->'from'->>'pipelineId'`)
    .where(where)
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(limit);
  if (runRows.length === 0) return [];
  const versionIds = [...new Set(runRows.map((r) => r.versionId))];
  const docs = await db
    .select({ id: pipelineVersions.id, doc: pipelineVersions.doc })
    .from(pipelineVersions)
    .where(inArray(pipelineVersions.id, versionIds));
  const orders = new Map(
    docs.map((d) => [d.id, new Map(flowOrder(d.doc).map((id, i) => [id, i]))]),
  );
  const docOf = new Map(docs.map((d) => [d.id, d.doc]));
  const queuedJob = sql<boolean>`${jobs.status} = 'queued'`;
  const nodeRows = await db
    .select({
      runId: runNodes.runId,
      nodeId: runNodes.nodeId,
      state: runNodes.state,
      ports: runNodes.ports,
      error: runNodes.error,
      startedAt: runNodes.startedAt,
      finishedAt: runNodes.finishedAt,
      evidenceCount: sql<number>`(SELECT count(*)::int FROM ${evidence}
        WHERE ${evidence.runId} = ${runNodes.runId} AND ${evidence.nodeId} = ${runNodes.nodeId}
          AND ${evidence.entityType} = 'company')`,
      jobQueued: sql<boolean>`coalesce(${runNodes.state} = 'queued' AND ${queuedJob}, false)`,
      jobLeased: sql<boolean>`${nodeRunning}`,
      declined: sql<boolean>`${nodeDeclined}`,
      waitReason: sql<string | null>`CASE WHEN ${nodeHeld} THEN ${HELD_REASON}
        WHEN ${runNodes.state} = 'queued' AND ${queuedJob} AND ${runs.state} = 'running'
        THEN ${waitReason(now, sql`${jobs.requires}`, sql`${jobs.requiresAny}`)} END`,
    })
    .from(runNodes)
    .innerJoin(runs, eq(runs.id, runNodes.runId))
    .leftJoin(jobs, eq(jobs.id, runNodes.jobId))
    .where(
      inArray(
        runNodes.runId,
        runRows.map((r) => r.id),
      ),
    );
  const nodesByRun = Map.groupBy(nodeRows, (n) => n.runId);
  return runRows.map((run) => {
    const order = orders.get(run.versionId);
    const own = (nodesByRun.get(run.id) ?? []).sort(
      (a, b) => (order?.get(a.nodeId) ?? 0) - (order?.get(b.nodeId) ?? 0),
    );
    const doc = docOf.get(run.versionId);
    const nodes: RunNodeView[] = own.map((n) => ({
      nodeId: n.nodeId,
      state: n.jobLeased ? "running" : n.declined ? "skipped" : n.state,
      ports: n.ports,
      error: n.error,
      startedAt: iso(n.startedAt),
      finishedAt: iso(n.finishedAt),
      evidenceCount: n.evidenceCount,
      waitReason: n.waitReason,
      question: n.state === "held" ? questionOf(doc, n.nodeId) : null,
    }));
    const queuedNodes = own.filter((n) => n.state === "queued");
    const state =
      run.state !== "running"
        ? run.state
        : nodes.some((n) => n.waitReason !== null)
          ? "waiting"
          : queuedNodes.length > 0 && queuedNodes.every((n) => n.jobQueued)
            ? "queued"
            : "running";
    return {
      id: run.id,
      pipelineId: run.pipelineId,
      pipelineName: run.pipelineName,
      version: run.version,
      trigger: run.trigger,
      startedBy:
        run.starterId !== null && run.starterName !== null
          ? { pipelineId: run.starterId, name: run.starterName }
          : null,
      entity:
        run.entityId && run.entityName !== null
          ? { type: "company", id: run.entityId, name: run.entityName }
          : null,
      state,
      reason: run.reason,
      createdAt: run.createdAt.toISOString(),
      finishedAt: iso(run.finishedAt),
      nodes,
    };
  });
}

/** The entity's newest runs up to `limit`, newest first. */
export const entityRuns = (db: Db, entity: EntityRef, now: Date, limit: number) =>
  viewRuns(db, now, {
    where: and(eq(runs.entityType, entity.type), eq(runs.entityId, entity.id)),
    limit,
  });

const RUNS_CURSOR = "pipeline-runs";
const RunsCursorShape = z.tuple([cursorDatetime, z.uuid()]);

/** True for a held run node, or one that is queued with a queued job no live session could claim; reads `run_nodes`, `jobs` and `runs`. */
const nodeWaiting = (now: Date): SQL =>
  sql`(${nodeHeld} OR (${runNodes.state} = 'queued' AND ${jobs.status} = 'queued'
    AND ${runs.state} = 'running'
    AND ${waitReason(now, sql`${jobs.requires}`, sql`${jobs.requiresAny}`)} IS NOT NULL))`;

/** True when a node of the outer run is waiting. */
export const hasWaitingNode = (now: Date): SQL =>
  sql`EXISTS (SELECT 1 FROM ${runNodes} LEFT JOIN ${jobs} ON ${jobs.id} = ${runNodes.jobId}
    WHERE ${runNodes.runId} = ${runs.id} AND coalesce(${nodeWaiting(now)}, false))`;

/** True for a done run node whose step builder had nothing to do; reads `run_nodes`. */
const nodeDeclined = sql<boolean>`(${runNodes.state} = 'done' AND coalesce(${runNodes.outcome} @> '{"declined": true}'::jsonb, false))`;

/** True when the run's `node` is in `state`: `skipped` includes a declined node, `waiting` is a held node or a queued node whose queued job no live session could claim, `running` one whose job a worker holds, `queued` the rest of the queued. */
function nodeInState(now: Date, node: string, state: string | undefined): SQL {
  const match =
    state === undefined
      ? sql`true`
      : state === "waiting"
        ? sql`coalesce(${nodeWaiting(now)}, false)`
        : state === "running"
          ? nodeRunning
          : state === "queued"
            ? sql`${runNodes.state} = 'queued' AND NOT ${nodeRunning}
                AND NOT coalesce(${nodeWaiting(now)}, false)`
            : state === "done"
              ? sql`${runNodes.state} = 'done' AND NOT ${nodeDeclined}`
              : state === "skipped"
                ? sql`(${runNodes.state} = 'skipped' OR ${nodeDeclined})`
                : sql`${runNodes.state} = ${state}`;
  return sql`EXISTS (SELECT 1 FROM ${runNodes} LEFT JOIN ${jobs} ON ${jobs.id} = ${runNodes.jobId}
    WHERE ${runNodes.runId} = ${runs.id} AND ${runNodes.nodeId} = ${node} AND ${match})`;
}

/** A page of the pipeline's runs, newest first; undefined when the pipeline or the asked version does not exist. */
export async function pipelineRuns(
  db: Db,
  pipelineId: string,
  query: PipelineRunsQuery,
  now: Date,
): Promise<PipelineRunsPage | undefined> {
  const [pipeline] = await db
    .select({ id: pipelines.id })
    .from(pipelines)
    .where(eq(pipelines.id, pipelineId));
  if (!pipeline) return undefined;
  const filters: (SQL | undefined)[] = [eq(runs.pipelineId, pipelineId)];
  if (query.version !== undefined) {
    const [version] = await db
      .select({ id: pipelineVersions.id })
      .from(pipelineVersions)
      .where(
        and(
          eq(pipelineVersions.pipelineId, pipelineId),
          eq(pipelineVersions.version, query.version),
        ),
      );
    if (!version) return undefined;
    filters.push(eq(runs.versionId, version.id));
  }
  if (query.node !== undefined) filters.push(nodeInState(now, query.node, query.nodeState));
  if (query.cursor) {
    const [at, id] = decodeCursor(RUNS_CURSOR, query.cursor, RunsCursorShape);
    filters.push(sql`(${runs.createdAt}, ${runs.id}) < (${at}::timestamptz, ${id}::uuid)`);
  }
  const rows = await viewRuns(db, now, { where: and(...filters), limit: query.limit + 1 });
  return takePage(rows, query.limit, RUNS_CURSOR, (r) => [r.createdAt, r.id]);
}

/** At most this many findings of a node are returned with a run. */
const EVIDENCE_PER_NODE = 50;

/** One run with its nodes' attempts, connector, usage, admitted counts and first findings; undefined when it does not exist. */
export async function runDetail(db: Db, runId: string, now: Date): Promise<RunDetail | undefined> {
  const [run] = await viewRuns(db, now, { where: eq(runs.id, runId), limit: 1 });
  if (!run) return undefined;
  const jobRows = await db
    .select({
      nodeId: runNodes.nodeId,
      attempts: jobs.attempts,
      connector: jobs.connector,
      usage: sql<RunDetail["nodes"][number]["usage"]>`${jobs.result}->'usage'`,
      admitted: sql<
        RunDetail["nodes"][number]["admitted"]
      >`CASE WHEN ${runNodes.admitted} IS NULL THEN NULL
        ELSE jsonb_build_object(
          'created', jsonb_array_length(${runNodes.admitted}->'created'),
          'blocklisted', jsonb_array_length(${runNodes.admitted}->'blocklisted'),
          'known', ${runNodes.admitted}->'known') END`,
      decision: sql<RunDetail["nodes"][number]["decision"]>`CASE
        WHEN ${runNodes.outcome}->>'decision' IN ('approve', 'reject') AND ${runNodes.outcome} ? 'via'
        THEN jsonb_build_object(
          'decision', ${runNodes.outcome}->'decision',
          'note', ${runNodes.outcome}->'note',
          'by', (SELECT ${users.name} FROM ${users} WHERE ${users.id}::text = ${runNodes.outcome}->>'by'),
          'at', ${runNodes.outcome}->'at',
          'via', ${runNodes.outcome}->'via') END`,
    })
    .from(runNodes)
    .leftJoin(jobs, eq(jobs.id, runNodes.jobId))
    .where(eq(runNodes.runId, runId));
  const ranked = db
    .select({
      id: evidence.id,
      nodeId: evidence.nodeId,
      entityId: evidence.entityId,
      kind: evidence.kind,
      value: evidence.value,
      sourceUrl: sql<string>`${evidence.sourceUrl}`.as("source_url"),
      sourceQuote: evidence.sourceQuote,
      seenAt: evidence.seenAt,
      rank: sql<number>`row_number() OVER (PARTITION BY ${evidence.nodeId} ORDER BY ${evidence.kind}, ${evidence.id})`.as(
        "rank",
      ),
    })
    .from(evidence)
    .where(and(eq(evidence.runId, runId), eq(evidence.entityType, "company")))
    .as("ranked");
  const evidenceRows = await db
    .select({
      id: ranked.id,
      nodeId: ranked.nodeId,
      entityId: ranked.entityId,
      entityName: companies.name,
      kind: ranked.kind,
      value: ranked.value,
      sourceUrl: ranked.sourceUrl,
      sourceQuote: ranked.sourceQuote,
      seenAt: ranked.seenAt,
    })
    .from(ranked)
    .innerJoin(companies, eq(companies.id, ranked.entityId))
    .where(lte(ranked.rank, EVIDENCE_PER_NODE))
    .orderBy(ranked.nodeId, ranked.kind, ranked.id);
  const evidenceByNode = Map.groupBy(evidenceRows, (e) => e.nodeId);
  const jobByNode = new Map(jobRows.map((j) => [j.nodeId, j]));
  return {
    ...run,
    nodes: run.nodes.map((n) => {
      const job = jobByNode.get(n.nodeId);
      return {
        ...n,
        attempts: job?.attempts ?? null,
        connector: job?.connector ?? null,
        usage: job?.usage ?? null,
        admitted: job?.admitted ?? null,
        decision: job?.decision ?? null,
        evidence: (evidenceByNode.get(n.nodeId) ?? []).map(
          (e): RunEvidence => ({
            id: e.id,
            entity: { type: "company", id: e.entityId, name: e.entityName },
            kind: e.kind,
            value: e.value,
            source: {
              url: e.sourceUrl,
              ...(e.sourceQuote === null ? {} : { quote: e.sourceQuote }),
            },
            seenAt: e.seenAt.toISOString(),
          }),
        ),
      };
    }),
  };
}

type CountRow = {
  node_id: string;
  pending: number;
  queued: number;
  waiting: number;
  running: number;
  done: number;
  skipped: number;
  failed: number;
  wait_reasons: string[] | null;
};

/** Every node of a version in flow order with its run counts, and the pipeline's versions with runs in flight; the latest version unless one is asked for, undefined when the pipeline or version does not exist. */
export async function pipelineCounts(
  db: Db,
  pipelineId: string,
  version: number | undefined,
  now: Date,
): Promise<PipelineCounts | undefined> {
  const [row] = await db
    .select({
      id: pipelineVersions.id,
      version: pipelineVersions.version,
      doc: pipelineVersions.doc,
    })
    .from(pipelineVersions)
    .where(
      and(
        eq(pipelineVersions.pipelineId, pipelineId),
        version === undefined ? undefined : eq(pipelineVersions.version, version),
      ),
    )
    .orderBy(desc(pipelineVersions.version))
    .limit(1);
  if (!row) return undefined;
  const counted = await db.execute<CountRow>(sql`
    WITH sets AS (
      SELECT DISTINCT ${jobs.requires} AS requires, ${jobs.requiresAny} AS requires_any
      FROM ${runNodes}
        INNER JOIN ${runs} ON ${runs.id} = ${runNodes.runId}
        INNER JOIN ${jobs} ON ${jobs.id} = ${runNodes.jobId}
      WHERE ${runs.pipelineId} = ${pipelineId} AND ${runs.versionId} = ${row.id}
        AND ${runs.state} = 'running'
        AND ${runNodes.state} = 'queued' AND ${jobs.status} = 'queued'
    ), reasons AS (
      SELECT requires, requires_any,
        ${waitReason(now, sql`sets.requires`, sql`sets.requires_any`)} AS reason
      FROM sets
    )
    SELECT node_id,
      (count(*) FILTER (WHERE state = 'pending'))::int AS pending,
      (count(*) FILTER (WHERE state = 'queued' AND reason IS NULL
        AND job_status IS DISTINCT FROM 'leased'))::int AS queued,
      (count(*) FILTER (WHERE reason IS NOT NULL))::int AS waiting,
      (count(*) FILTER (WHERE job_status = 'leased'))::int AS running,
      (count(*) FILTER (WHERE state = 'done' AND NOT declined))::int AS done,
      (count(*) FILTER (WHERE state = 'skipped' OR declined))::int AS skipped,
      (count(*) FILTER (WHERE state = 'failed'))::int AS failed,
      array_agg(DISTINCT reason ORDER BY reason) FILTER (WHERE reason IS NOT NULL) AS wait_reasons
    FROM (SELECT ${runNodes.nodeId} AS node_id, ${runNodes.state} AS state,
        ${nodeDeclined} AS declined, ${jobs.status} AS job_status,
        CASE WHEN ${nodeHeld} THEN ${HELD_REASON} ELSE reasons.reason END AS reason
      FROM ${runNodes}
        INNER JOIN ${runs} ON ${runs.id} = ${runNodes.runId}
        LEFT JOIN ${jobs} ON ${jobs.id} = ${runNodes.jobId}
          AND ${jobs.status} IN ('queued', 'leased')
          AND ${runNodes.state} = 'queued' AND ${runs.state} = 'running'
        LEFT JOIN reasons ON ${jobs.status} = 'queued'
          AND reasons.requires = ${jobs.requires} AND reasons.requires_any = ${jobs.requiresAny}
      WHERE ${runs.pipelineId} = ${pipelineId} AND ${runs.versionId} = ${row.id}) AS nodes
    GROUP BY node_id`);
  const active = await db
    .select({ version: pipelineVersions.version, runs: sql<number>`count(*)::int` })
    .from(runs)
    .innerJoin(pipelineVersions, eq(pipelineVersions.id, runs.versionId))
    .where(and(eq(runs.pipelineId, pipelineId), eq(runs.state, "running")))
    .groupBy(pipelineVersions.version)
    .orderBy(desc(pipelineVersions.version));
  const byNode = new Map(counted.map((c) => [c.node_id, c]));
  const nodeById = new Map(row.doc.nodes.map((n) => [n.id, n]));
  return {
    version: row.version,
    active,
    nodes: flowOrder(row.doc).map((nodeId) => {
      const c = byNode.get(nodeId);
      return {
        nodeId,
        type: nodeById.get(nodeId)?.type ?? "",
        counts: {
          pending: c?.pending ?? 0,
          queued: c?.queued ?? 0,
          waiting: c?.waiting ?? 0,
          running: c?.running ?? 0,
          done: c?.done ?? 0,
          skipped: c?.skipped ?? 0,
          failed: c?.failed ?? 0,
        },
        waitReasons: c?.wait_reasons ?? [],
      };
    }),
  };
}
