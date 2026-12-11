import type {
  PipelineDetail,
  PipelineDoc,
  PipelineListItem,
  PipelineVersion,
} from "@willy/shared/engine";
import { CronConfigSchema, SubscribeConfigSchema } from "@willy/shared/nodes";
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  pipelineCrons,
  pipelineSubscriptions,
  pipelines,
  pipelineVersions,
  runs,
} from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { registeredNode } from "./registry";
import { hasWaitingNode } from "./run-views";
import { seededPipelines } from "./seed";

/** The advisory lock every save and every subscribing create takes, so no two of them close a cycle together or drop a node another subscribes to. */
const SUBSCRIPTIONS_LOCK_KEY = 7_340_053;

/** A refusal of a saved graph, under its path in the save request. */
export interface SaveIssue {
  code: "custom";
  path: (string | number)[];
  message: string;
}

const latest = sql<number>`max(${pipelineVersions.version})`;

/** Every pipeline with its latest version, its seed slug and its runs in flight and waiting, by name. */
export async function listPipelines(db: Db, now: Date): Promise<PipelineListItem[]> {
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
    .orderBy(sql`lower(${pipelines.name})`, pipelines.name, pipelines.id);
  const running = await db
    .select({
      pipelineId: runs.pipelineId,
      active: sql<number>`count(*)::int`,
      waiting: sql<number>`(count(*) FILTER (WHERE ${hasWaitingNode(now)}))::int`,
    })
    .from(runs)
    .where(eq(runs.state, "running"))
    .groupBy(runs.pipelineId);
  const byPipeline = new Map(running.map((r) => [r.pipelineId, r]));
  const seedOf = new Map(Object.entries(await seededPipelines(db)).map(([slug, id]) => [id, slug]));
  return rows.map((r) => ({
    ...r,
    ...(seedOf.has(r.id) && { seed: seedOf.get(r.id) }),
    updatedAt: r.updatedAt.toISOString(),
    runs: {
      active: byPipeline.get(r.id)?.active ?? 0,
      waiting: byPipeline.get(r.id)?.waiting ?? 0,
    },
  }));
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

/** One version of a pipeline, or undefined when the pipeline or the version does not exist. */
export async function readPipelineVersion(
  db: Db,
  id: string,
  version: number,
): Promise<PipelineVersion | undefined> {
  const [row] = await db
    .select({
      version: pipelineVersions.version,
      createdAt: pipelineVersions.createdAt,
      doc: pipelineVersions.doc,
    })
    .from(pipelineVersions)
    .where(and(eq(pipelineVersions.pipelineId, id), eq(pipelineVersions.version, version)));
  return row && { ...row, createdAt: row.createdAt.toISOString() };
}

/** Creates a pipeline with its first version, or returns why its subscriptions are refused. */
export async function createPipeline(
  db: DbOrTx,
  input: { name: string; doc: PipelineDoc },
  now: Date,
): Promise<{ id: string } | { issues: SaveIssue[] }> {
  return db.transaction(async (tx) => {
    if (input.doc.nodes.some((n) => n.type === "subscribe")) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${SUBSCRIPTIONS_LOCK_KEY})`);
    }
    const issues = await subscriptionIssues(tx, undefined, input.doc);
    if (issues.length > 0) return { issues };
    const [pipeline] = await tx
      .insert(pipelines)
      .values({ name: input.name, createdAt: now, updatedAt: now })
      .returning({ id: pipelines.id });
    if (!pipeline) throw new Error("pipeline insert returned no row");
    await tx
      .insert(pipelineVersions)
      .values({ pipelineId: pipeline.id, version: 1, doc: input.doc, createdAt: now });
    await deriveTriggers(tx, pipeline.id, input.doc, now);
    touch(tx, { kind: "pipelines" });
    return { id: pipeline.id };
  });
}

/** A save refused because a newer version than its `basedOn` exists. */
export interface PipelineChanged {
  error: "changed_since";
  at: string;
  by: null;
  via: null;
  version: number;
}

/** Saves a new version and renames the pipeline, unless it does not exist, moved past `basedOn` or its subscriptions are refused. */
export async function savePipeline(
  db: Db,
  id: string,
  input: { name: string; doc: PipelineDoc; basedOn?: number },
  now: Date,
): Promise<"saved" | "not_found" | PipelineChanged | { issues: SaveIssue[] }> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: pipelines.id })
      .from(pipelines)
      .where(eq(pipelines.id, id))
      // Not FOR UPDATE: another save's subscription insert takes KEY SHARE on this row.
      .for("no key update");
    if (!locked) return "not_found";
    const [head] = await tx
      .select({ version: pipelineVersions.version, createdAt: pipelineVersions.createdAt })
      .from(pipelineVersions)
      .where(eq(pipelineVersions.pipelineId, id))
      .orderBy(desc(pipelineVersions.version))
      .limit(1);
    const version = head?.version ?? 0;
    if (head && input.basedOn !== undefined && input.basedOn < version) {
      const at = head.createdAt.toISOString();
      return { error: "changed_since", at, by: null, via: null, version };
    }
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SUBSCRIPTIONS_LOCK_KEY})`);
    const issues = [
      ...(await subscribedNodeIssues(tx, id, input.doc)),
      ...(await subscriptionIssues(tx, id, input.doc)),
    ];
    if (issues.length > 0) return { issues };
    await tx
      .insert(pipelineVersions)
      .values({ pipelineId: id, version: version + 1, doc: input.doc, createdAt: now });
    await tx
      .update(pipelines)
      .set({ name: input.name, updatedAt: now })
      .where(eq(pipelines.id, id));
    await deriveTriggers(tx, id, input.doc, now);
    touch(tx, { kind: "pipelines" });
    return "saved";
  });
}

/** Refuses each node another pipeline subscribes to that the doc drops or keeps on a type that does not emit, naming that pipeline. */
async function subscribedNodeIssues(
  tx: Tx,
  pipelineId: string,
  doc: PipelineDoc,
): Promise<SaveIssue[]> {
  const kept = doc.nodes.filter((n) => registeredNode(n.type)?.emits).map((n) => n.id);
  const dropped = await tx
    .selectDistinct({ name: pipelines.name, nodeId: pipelineSubscriptions.fromNodeId })
    .from(pipelineSubscriptions)
    .innerJoin(pipelines, eq(pipelines.id, pipelineSubscriptions.pipelineId))
    .where(
      and(
        eq(pipelineSubscriptions.fromPipelineId, pipelineId),
        notInArray(pipelineSubscriptions.fromNodeId, kept),
      ),
    )
    .orderBy(pipelineSubscriptions.fromNodeId, pipelines.name);
  return dropped.map(({ name, nodeId }) => ({
    code: "custom",
    path: ["doc"],
    message: `${name} subscribes to node ${nodeId}; remove that subscription first`,
  }));
}

/** Refuses each subscribed output whose pipeline or node is missing, whose node does not emit, or that closes a cycle back to this pipeline. */
async function subscriptionIssues(
  tx: Tx,
  pipelineId: string | undefined,
  doc: PipelineDoc,
): Promise<SaveIssue[]> {
  const outputs = doc.nodes.flatMap((n, i) =>
    n.type === "subscribe"
      ? SubscribeConfigSchema.parse(n.config).outputs.map((o, j) => ({
          ...o,
          path: ["doc", "nodes", i, "config", "outputs", j],
        }))
      : [],
  );
  if (outputs.length === 0) return [];
  const targets = [...new Set(outputs.map((o) => o.pipelineId))];
  const found = await tx.execute<{
    pipelineId: string;
    nodeId: string | null;
    type: string | null;
  }>(
    sql`SELECT v.pipeline_id AS "pipelineId", n->>'id' AS "nodeId", n->>'type' AS "type"
      FROM (SELECT DISTINCT ON (pipeline_id) pipeline_id, doc FROM ${pipelineVersions}
        WHERE ${inArray(pipelineVersions.pipelineId, targets)}
        ORDER BY pipeline_id, version DESC) v
      LEFT JOIN LATERAL jsonb_array_elements(v.doc->'nodes') n
        ON ${inArray(sql`n->>'id'`, [...new Set(outputs.map((o) => o.nodeId))])}`,
  );
  const typeOf = (o: { pipelineId: string; nodeId: string }) =>
    found.find((f) => f.pipelineId === o.pipelineId && f.nodeId === o.nodeId)?.type;
  const reaching = pipelineId ? await reachingBack(tx, pipelineId, targets) : new Set<string>();
  return outputs.flatMap((o) => {
    const issue = (message: string): SaveIssue[] => [{ code: "custom", path: o.path, message }];
    if (!found.some((f) => f.pipelineId === o.pipelineId)) {
      return issue(`no pipeline ${o.pipelineId}`);
    }
    const type = typeOf(o);
    if (!type) return issue(`pipeline ${o.pipelineId} has no node ${o.nodeId}`);
    if (!registeredNode(type)?.emits) return issue(`node ${o.nodeId} (${type}) does not emit`);
    if (reaching.has(o.pipelineId)) return issue(`subscribing to ${o.pipelineId} closes a cycle`);
    return [];
  });
}

/** The targets that are this pipeline or receive its entities through subscriptions, so subscribing to them closes a cycle. */
async function reachingBack(tx: Tx, pipelineId: string, targets: string[]): Promise<Set<string>> {
  const rows = await tx.execute<{ id: string }>(
    sql`WITH RECURSIVE reach(id) AS (
        SELECT ${pipelineId}::uuid
        UNION
        SELECT s.pipeline_id FROM ${pipelineSubscriptions} s JOIN reach r ON s.from_pipeline_id = r.id
      )
      SELECT id FROM reach WHERE ${inArray(sql`id`, targets)}`,
  );
  return new Set(rows.map((r) => r.id));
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
