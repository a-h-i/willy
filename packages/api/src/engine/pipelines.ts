import type { NodeCount, PipelineDetail, PipelineDoc, PipelineSummary } from "@willy/shared/engine";
import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  pipelineCrons,
  pipelineSubscriptions,
  pipelines,
  pipelineVersions,
  runNodes,
  runs,
} from "../db/schema";
import type { Tx } from "../jobs/queue";
import { CronConfigSchema, SubscribeConfigSchema } from "./nodes/triggers";

const latest = sql<number>`max(${pipelineVersions.version})`;

/** Every pipeline with its latest version, newest save first. */
export async function listPipelines(db: Db): Promise<PipelineSummary[]> {
  const rows = await db
    .select({
      id: pipelines.id,
      name: pipelines.name,
      updatedAt: pipelines.updatedAt,
      version: latest,
    })
    .from(pipelines)
    .innerJoin(pipelineVersions, eq(pipelineVersions.pipelineId, pipelines.id))
    .groupBy(pipelines.id)
    .orderBy(desc(pipelines.updatedAt), pipelines.id);
  return rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() }));
}

/** A pipeline with its latest graph and its version list, or undefined. */
export async function readPipeline(db: Db, id: string): Promise<PipelineDetail | undefined> {
  const [pipeline] = await db.select().from(pipelines).where(eq(pipelines.id, id));
  if (!pipeline) return undefined;
  const versions = await db
    .select({
      version: pipelineVersions.version,
      createdAt: pipelineVersions.createdAt,
      doc: pipelineVersions.doc,
    })
    .from(pipelineVersions)
    .where(eq(pipelineVersions.pipelineId, id))
    .orderBy(desc(pipelineVersions.version));
  const [head] = versions;
  if (!head) return undefined;
  return {
    id,
    name: pipeline.name,
    version: head.version,
    updatedAt: pipeline.updatedAt.toISOString(),
    doc: head.doc,
    versions: versions.map((v) => ({ version: v.version, createdAt: v.createdAt.toISOString() })),
  };
}

/** Creates a pipeline with its first version. */
export async function createPipeline(
  db: Db,
  input: { name: string; doc: PipelineDoc },
  now: Date,
): Promise<string> {
  return db.transaction(async (tx) => {
    const [pipeline] = await tx
      .insert(pipelines)
      .values({ name: input.name, createdAt: now, updatedAt: now })
      .returning({ id: pipelines.id });
    if (!pipeline) throw new Error("pipeline insert returned no row");
    await tx
      .insert(pipelineVersions)
      .values({ pipelineId: pipeline.id, version: 1, doc: input.doc, createdAt: now });
    await deriveTriggers(tx, pipeline.id, input.doc, now);
    return pipeline.id;
  });
}

/** Saves a new version and renames the pipeline; false when it does not exist. */
export async function savePipeline(
  db: Db,
  id: string,
  input: { name: string; doc: PipelineDoc },
  now: Date,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: pipelines.id })
      .from(pipelines)
      .where(eq(pipelines.id, id))
      .for("update");
    if (!locked) return false;
    const [row] = await tx
      .select({ next: sql<number>`coalesce(max(${pipelineVersions.version}), 0) + 1` })
      .from(pipelineVersions)
      .where(eq(pipelineVersions.pipelineId, id));
    await tx
      .insert(pipelineVersions)
      .values({ pipelineId: id, version: row?.next ?? 1, doc: input.doc, createdAt: now });
    await tx
      .update(pipelines)
      .set({ name: input.name, updatedAt: now })
      .where(eq(pipelines.id, id));
    await deriveTriggers(tx, id, input.doc, now);
    return true;
  });
}

/** Replaces the pipeline's crons and subscriptions with its saved graph's; a cron keeps its next time while its interval is unchanged. */
async function deriveTriggers(tx: Tx, pipelineId: string, doc: PipelineDoc, now: Date) {
  const crons = doc.nodes.flatMap((n) => {
    if (n.type !== "cron") return [];
    const config = CronConfigSchema.parse(n.config);
    return config.enabled ? [{ nodeId: n.id, everyMinutes: config.everyMinutes }] : [];
  });
  await tx.delete(pipelineCrons).where(
    and(
      eq(pipelineCrons.pipelineId, pipelineId),
      notInArray(
        pipelineCrons.nodeId,
        crons.map((c) => c.nodeId),
      ),
    ),
  );
  if (crons.length > 0) {
    await tx
      .insert(pipelineCrons)
      .values(
        crons.map((c) => ({
          pipelineId,
          ...c,
          nextAt: new Date(now.getTime() + c.everyMinutes * 60_000),
        })),
      )
      .onConflictDoUpdate({
        target: [pipelineCrons.pipelineId, pipelineCrons.nodeId],
        set: {
          everyMinutes: sql`excluded.every_minutes`,
          nextAt: sql`CASE WHEN ${pipelineCrons.everyMinutes} = excluded.every_minutes
            THEN ${pipelineCrons.nextAt} ELSE excluded.next_at END`,
        },
      });
  }
  await tx.delete(pipelineSubscriptions).where(eq(pipelineSubscriptions.pipelineId, pipelineId));
  const subscriptions = doc.nodes.flatMap((n) =>
    n.type === "subscribe"
      ? SubscribeConfigSchema.parse(n.config).outputs.map((o) => ({
          pipelineId,
          nodeId: n.id,
          fromPipelineId: o.pipelineId,
          fromNodeId: o.nodeId,
        }))
      : [],
  );
  if (subscriptions.length > 0) {
    await tx.insert(pipelineSubscriptions).values(subscriptions).onConflictDoNothing();
  }
}

/** Run counts per version, node and stored node state; undefined when the pipeline does not exist. */
export async function pipelineCounts(db: Db, id: string): Promise<NodeCount[] | undefined> {
  const [pipeline] = await db
    .select({ id: pipelines.id })
    .from(pipelines)
    .where(eq(pipelines.id, id));
  if (!pipeline) return undefined;
  return db
    .select({
      version: pipelineVersions.version,
      nodeId: runNodes.nodeId,
      state: runNodes.state,
      count: sql<number>`count(*)::int`,
    })
    .from(runNodes)
    .innerJoin(runs, eq(runs.id, runNodes.runId))
    .innerJoin(pipelineVersions, eq(pipelineVersions.id, runs.versionId))
    .where(eq(runs.pipelineId, id))
    .groupBy(pipelineVersions.version, runNodes.nodeId, runNodes.state)
    .orderBy(pipelineVersions.version, runNodes.nodeId, runNodes.state);
}
