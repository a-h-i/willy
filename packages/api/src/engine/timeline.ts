import type { EntityRef, RunNodeView, RunView } from "@willy/shared/engine";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { evidence, jobs, pipelineVersions, runNodes, runs } from "../db/schema";
import { liveSessionSatisfies, unofferedCapabilities } from "../jobs/offers";

const iso = (date: Date | null) => date?.toISOString() ?? null;

const waitReason = (unmet: string[], requires: string[]) =>
  unmet.length > 0
    ? `no worker offers ${unmet.join(", ")}`
    : `no single worker offers ${requires.join(", ")}`;

/** The entity's newest runs up to `limit`, newest first, with their nodes; `waiting` and `queued` are derived from the queued jobs and the live sessions. */
export async function entityRuns(
  db: Db,
  entity: EntityRef,
  now: Date,
  limit: number,
): Promise<RunView[]> {
  const runRows = await db
    .select({
      id: runs.id,
      pipelineId: runs.pipelineId,
      version: pipelineVersions.version,
      state: runs.state,
      reason: runs.reason,
      createdAt: runs.createdAt,
      finishedAt: runs.finishedAt,
    })
    .from(runs)
    .innerJoin(pipelineVersions, eq(pipelineVersions.id, runs.versionId))
    .where(and(eq(runs.entityType, entity.type), eq(runs.entityId, entity.id)))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(limit);
  if (runRows.length === 0) return [];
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
      unmet: sql<string[]>`CASE WHEN ${runNodes.state} = 'queued' AND ${queuedJob}
          AND NOT ${liveSessionSatisfies(now, sql`${jobs.requires}`)}
        THEN ${unofferedCapabilities(now, sql`${jobs.requires}`)} END`,
      requires: jobs.requires,
    })
    .from(runNodes)
    .leftJoin(jobs, eq(jobs.id, runNodes.jobId))
    .where(
      inArray(
        runNodes.runId,
        runRows.map((r) => r.id),
      ),
    )
    .orderBy(runNodes.runId, runNodes.nodeId);
  const nodesByRun = Map.groupBy(nodeRows, (n) => n.runId);
  return runRows.map((run) => {
    const own = nodesByRun.get(run.id) ?? [];
    const nodes: RunNodeView[] = own.map((n) => ({
      nodeId: n.nodeId,
      state: n.state,
      ports: n.ports,
      error: n.error,
      startedAt: iso(n.startedAt),
      finishedAt: iso(n.finishedAt),
      evidenceCount: n.evidenceCount,
      waitReason: n.unmet === null ? null : waitReason(n.unmet, n.requires ?? []),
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
      version: run.version,
      state,
      reason: run.reason,
      createdAt: run.createdAt.toISOString(),
      finishedAt: iso(run.finishedAt),
      nodes,
    };
  });
}
