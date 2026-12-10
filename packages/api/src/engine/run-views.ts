import type { EntityRef, PipelineDoc, RunNodeView, RunView } from "@willy/shared/engine";
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  companies,
  evidence,
  jobs,
  pipelines,
  pipelineVersions,
  runNodes,
  runs,
} from "../db/schema";
import { waitReason } from "../jobs/offers";

const iso = (date: Date | null) => date?.toISOString() ?? null;

/** The node ids of a graph in flow order: each node after its predecessors, ties by id. */
export function flowOrder(doc: PipelineDoc): string[] {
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

/** Which runs `viewRuns` reads: a condition on `runs`, newest first, at most `limit`. */
interface Selection {
  where: SQL | undefined;
  limit: number;
}

/** The selected runs, newest first, with their nodes in flow order; `waiting` and `queued` are derived from the queued jobs and the live sessions. */
async function viewRuns(db: Db, now: Date, { where, limit }: Selection): Promise<RunView[]> {
  const runRows = await db
    .select({
      id: runs.id,
      pipelineId: runs.pipelineId,
      pipelineName: pipelines.name,
      versionId: runs.versionId,
      version: pipelineVersions.version,
      trigger: sql<RunView["trigger"]>`${runs.trigger}->>'kind'`,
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
        WHERE ${evidence.runId} = ${runNodes.runId} AND ${evidence.nodeId} = ${runNodes.nodeId})`,
      jobQueued: sql<boolean>`coalesce(${runNodes.state} = 'queued' AND ${queuedJob}, false)`,
      waitReason: sql<string | null>`CASE WHEN ${runNodes.state} = 'queued' AND ${queuedJob}
        THEN ${waitReason(now, sql`${jobs.requires}`, sql`${jobs.requiresAny}`)} END`,
    })
    .from(runNodes)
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
    const nodes: RunNodeView[] = own.map((n) => ({
      nodeId: n.nodeId,
      state: n.state,
      ports: n.ports,
      error: n.error,
      startedAt: iso(n.startedAt),
      finishedAt: iso(n.finishedAt),
      evidenceCount: n.evidenceCount,
      waitReason: n.waitReason,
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
