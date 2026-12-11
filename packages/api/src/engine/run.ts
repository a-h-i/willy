import type { EntityRef, Finding, JsonValue, PipelineDoc, StepResult } from "@willy/shared/engine";
import { errorMessage, type Logger, silentLogger } from "@willy/shared/log";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { ZodError } from "zod";
import { admit } from "../companies/admit";
import {
  companies,
  evidence,
  pipelineSubscriptions,
  pipelineVersions,
  type RunNodeState,
  runNodes,
  runs,
} from "../db/schema";
import { cancelQueued, enqueue, InvalidResultError, issuesLine, type Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { type RegisteredNode, registeredNode } from "./registry";
import type { InlineResult, NodeContext, NodeResult, RunTrigger, TriggerRequest } from "./types";
import { currentView } from "./view";

export interface EngineOptions {
  now?: Date;
  logger?: Logger;
}

/** A completed step's result, its job's final failure, or a decision on a held node: the out ports it takes and its outcome. */
export type StepEvent =
  | { nodeId: string; result: StepResult }
  | { nodeId: string; failed: string }
  | { nodeId: string; decided: { ports: string[]; outcome: JsonValue } };

type DocNode = PipelineDoc["nodes"][number];

/** The outcome of a node whose step builder had nothing to do. */
const DECLINED: JsonValue = { declined: true };

const RUN_STOPPED = "run stopped";
const STOPPED_BY_PERSON = "stopped by a person";

/** A locked running run with its pinned graph. */
interface ActiveRun {
  id: string;
  pipelineId: string;
  versionId: string;
  entity: EntityRef | null;
  trigger: RunTrigger;
  doc: PipelineDoc;
}

/** One engine pass: the transaction, the run, the clock and the logger. */
interface Pass {
  tx: Tx;
  run: ActiveRun;
  now: Date;
  logger: Logger;
}

interface NodeState {
  state: RunNodeState;
  ports: string[];
}

/** What a node's result records: its findings, the entities it found and the entities it emits. */
type NodeOutput = Pick<InlineResult, "findings" | "entities" | "emit">;

const pass = (tx: Tx, run: ActiveRun, opts: EngineOptions): Pass => ({
  tx,
  run,
  now: opts.now ?? new Date(),
  logger: opts.logger ?? silentLogger,
});

/** Why a run did not start. */
export type StartSkip = "active_run" | "unknown_pipeline" | "no_trigger";

/** The trigger node a request fires in this graph; a click on a graph without trigger nodes fires none and starts every root. */
function resolveTrigger(doc: PipelineDoc, request: TriggerRequest): RunTrigger | undefined {
  const triggers = doc.nodes.filter((n) => registeredNode(n.type)?.execution === "trigger");
  if (triggers.length === 0) return request.kind === "click" ? request : undefined;
  const node =
    request.kind === "click"
      ? triggers.find((n) => n.type === "click")
      : triggers.find((n) => n.type === request.kind && n.id === request.nodeId);
  return node && { ...request, nodeId: node.id };
}

/** Starts a run of the pipeline's latest version over the entity (or none), unless one is already running or the graph lacks the trigger. */
export async function startRun(
  tx: Tx,
  input: { pipelineId: string; entity: EntityRef | null; trigger: TriggerRequest },
  opts: EngineOptions = {},
): Promise<{ runId: string } | { skipped: StartSkip }> {
  const { pipelineId, entity } = input;
  const now = opts.now ?? new Date();
  const [version] = await tx
    .select({ id: pipelineVersions.id, doc: pipelineVersions.doc })
    .from(pipelineVersions)
    .where(eq(pipelineVersions.pipelineId, pipelineId))
    .orderBy(desc(pipelineVersions.version))
    .limit(1);
  if (!version) return { skipped: "unknown_pipeline" };
  const trigger = resolveTrigger(version.doc, input.trigger);
  if (!trigger) return { skipped: "no_trigger" };
  const [inserted] = await tx
    .insert(runs)
    .values({
      pipelineId,
      versionId: version.id,
      entityType: entity?.type ?? null,
      entityId: entity?.id ?? null,
      state: "running",
      trigger,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: runs.id });
  if (!inserted) return { skipped: "active_run" };
  touch(tx, { kind: "pipelines" });
  const { nodes } = version.doc;
  if (nodes.length > 0) {
    await tx
      .insert(runNodes)
      .values(
        nodes.map((node) => ({ runId: inserted.id, nodeId: node.id, state: "pending" as const })),
      );
  }
  const run = {
    id: inserted.id,
    pipelineId,
    versionId: version.id,
    entity,
    trigger,
    doc: version.doc,
  };
  const p = pass(tx, run, opts);
  p.logger.debug({ runId: run.id, pipelineId, versionId: version.id }, "run started");
  await settle(p);
  return { runId: run.id };
}

/** Locks the run row; returns the run with its pinned graph while it is running. */
async function lockRunning(tx: Tx, runId: string): Promise<ActiveRun | undefined> {
  const [row] = await tx
    .select({
      id: runs.id,
      pipelineId: runs.pipelineId,
      versionId: runs.versionId,
      entityType: runs.entityType,
      entityId: runs.entityId,
      state: runs.state,
      trigger: runs.trigger,
      doc: pipelineVersions.doc,
    })
    .from(runs)
    .innerJoin(pipelineVersions, eq(pipelineVersions.id, runs.versionId))
    .where(eq(runs.id, runId))
    .for("update", { of: runs });
  if (row?.state !== "running") return undefined;
  const { entityType, entityId, state: _, ...run } = row;
  const entity = entityType && entityId ? { type: entityType, id: entityId } : null;
  return { ...run, entity };
}

/** Applies a step's result or failure to its queued node, or a decision to its held node, and settles the run; false, changing nothing, unless both are still waiting on it; throws on a decided port the node does not have. */
export async function advance(
  tx: Tx,
  runId: string,
  event: StepEvent,
  opts: EngineOptions = {},
): Promise<boolean> {
  const run = await lockRunning(tx, runId);
  if (!run) return false;
  const { nodeId } = event;
  const [node] = await tx
    .select({ state: runNodes.state })
    .from(runNodes)
    .where(and(eq(runNodes.runId, runId), eq(runNodes.nodeId, nodeId)));
  if (node?.state !== ("decided" in event ? "held" : "queued")) return false;
  if ("decided" in event) checkDecidedPorts(run, nodeId, event.decided.ports);
  touch(tx, { kind: "pipelines" });
  const p = pass(tx, run, opts);
  if ("failed" in event) {
    await stopRun(p, nodeId, event.failed);
    return true;
  }
  const recorded = await guarded(p, nodeId, async (sp) => {
    if ("decided" in event) {
      const { ports, outcome } = event.decided;
      await setNode(sp, nodeId, { state: "done", ports, outcome, finishedAt: sp.now });
      return [];
    }
    const docNode = run.doc.nodes.find((n) => n.id === nodeId);
    if (!docNode) throw new Error(`node ${nodeId} is not in the run's version`);
    const registered = registeredNode(docNode.type);
    if (!registered) throw new Error(`node type ${docNode.type} is not registered`);
    const ports = registered.def.outPorts(registered.def.configSchema.parse(docNode.config));
    const delivered = await record(sp, docNode, event.result);
    await setNode(sp, nodeId, { state: "done", ports, finishedAt: sp.now });
    return delivered;
  });
  if (!recorded) return true;
  p.logger.debug({ runId, nodeId }, "decided" in event ? "node decided" : "step done");
  await deliver(p, nodeId, recorded);
  await settle(p);
  return true;
}

/** Throws unless every decided port is an out port of the run's node. */
function checkDecidedPorts(run: ActiveRun, nodeId: string, ports: string[]): void {
  const docNode = run.doc.nodes.find((n) => n.id === nodeId);
  const registered = docNode && registeredNode(docNode.type);
  if (!docNode || !registered) throw new Error(`node ${nodeId} has no registered type`);
  const outPorts = registered.def.outPorts(registered.def.configSchema.parse(docNode.config));
  const unknown = ports.filter((port) => !outPorts.includes(port));
  if (unknown.length > 0) throw new Error(`node ${nodeId} has no port ${unknown.join(", ")}`);
}

/** Runs `act` in a savepoint; a throw rolls it back and stops the run at the node, returning undefined, except an invalid result, which is rethrown. */
async function guarded<T>(
  p: Pass,
  nodeId: string,
  act: (sp: Pass) => Promise<T>,
): Promise<T | undefined> {
  try {
    return await p.tx.transaction((tx) => act({ ...p, tx }));
  } catch (err) {
    if (err instanceof InvalidResultError) throw err;
    await stopRun(p, nodeId, err instanceof ZodError ? issuesLine(err) : errorMessage(err));
    return undefined;
  }
}

/** Fails the node, stops the run, cancels its queued jobs and closes every node still pending, queued or held. */
async function stopRun(p: Pass, nodeId: string, error: string): Promise<void> {
  const { tx, run, now } = p;
  await setNode(p, nodeId, { state: "failed", error, finishedAt: now });
  await tx
    .update(runs)
    .set({ state: "stopped", reason: `${nodeId}: ${error}`, finishedAt: now })
    .where(eq(runs.id, run.id));
  await cancelJobs(tx, run.id, await queuedJobIds(tx, run.id), now);
  await closeOpenNodes(tx, run.id, now);
  p.logger.debug({ runId: run.id, nodeId }, "run stopped");
}

/** The jobs of the run's queued nodes. */
async function queuedJobIds(tx: Tx, runId: string): Promise<string[]> {
  const queued = await tx
    .select({ jobId: runNodes.jobId })
    .from(runNodes)
    .where(and(eq(runNodes.runId, runId), eq(runNodes.state, "queued"), isNotNull(runNodes.jobId)));
  return queued.flatMap(({ jobId }) => (jobId === null ? [] : [jobId]));
}

/** Marks a stopped run's queued and held nodes failed and its pending nodes skipped. */
async function closeOpenNodes(tx: Tx, runId: string, now: Date): Promise<void> {
  const started = sql`${runNodes.state} IN ('queued', 'held')`;
  await tx
    .update(runNodes)
    .set({
      state: sql`CASE WHEN ${started} THEN 'failed' ELSE 'skipped' END`,
      error: sql`CASE WHEN ${started} THEN ${RUN_STOPPED} END`,
      finishedAt: now,
    })
    .where(and(eq(runNodes.runId, runId), inArray(runNodes.state, ["pending", "queued", "held"])));
}

/** Fails these queued jobs of a stopped run and their nodes. */
async function cancelJobs(tx: Tx, runId: string, jobIds: string[], now: Date): Promise<void> {
  const cancelled = await cancelQueued(tx, jobIds, RUN_STOPPED, { now });
  if (cancelled.length === 0) return;
  await tx
    .update(runNodes)
    .set({ state: "failed", error: RUN_STOPPED, finishedAt: now })
    .where(and(eq(runNodes.runId, runId), inArray(runNodes.jobId, cancelled)));
}

/** Stops the run at the node while it is running, cancels its queued jobs and closes its open nodes, each best effort. */
export async function forceStop(
  tx: Tx,
  runId: string,
  nodeId: string,
  error: string,
  opts: EngineOptions = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  const [stopped] = await tx
    .update(runs)
    .set({ state: "stopped", reason: `${nodeId}: ${error}`, finishedAt: now })
    .where(and(eq(runs.id, runId), eq(runs.state, "running")))
    .returning({ id: runs.id });
  const logger = opts.logger ?? silentLogger;
  if (stopped) {
    touch(tx, { kind: "pipelines" });
    await tx
      .transaction(async (sp) =>
        cancelQueued(sp, await queuedJobIds(sp, runId), RUN_STOPPED, { now }),
      )
      .catch((err: unknown) =>
        logger.error({ runId, err }, "cancelling a stopped run's jobs failed"),
      );
    await tx
      .transaction((sp) => closeOpenNodes(sp, runId, now))
      .catch((err: unknown) =>
        logger.error({ runId, err }, "closing a stopped run's nodes failed"),
      );
  }
  logger.debug({ runId, nodeId }, "run stopped");
}

/** Stops a running run for a person: cancels its queued jobs and closes its open nodes; a job leased at the time finishes with no effect. */
export async function stopByPerson(
  tx: Tx,
  runId: string,
  opts: EngineOptions = {},
): Promise<"stopped" | "not_running" | "not_found"> {
  if (!(await lockRunning(tx, runId))) {
    const [row] = await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId));
    return row ? "not_running" : "not_found";
  }
  const now = opts.now ?? new Date();
  await tx
    .update(runs)
    .set({ state: "stopped", reason: STOPPED_BY_PERSON, finishedAt: now })
    .where(eq(runs.id, runId));
  await cancelJobs(tx, runId, await queuedJobIds(tx, runId), now);
  await closeOpenNodes(tx, runId, now);
  touch(tx, { kind: "pipelines" });
  return "stopped";
}

/** Records a step job requeued after a failed attempt, and cancels it when its run is no longer running. */
export async function requeued(
  tx: Tx,
  runId: string,
  jobId: string,
  opts: EngineOptions = {},
): Promise<void> {
  const [run] = await tx
    .select({ state: runs.state })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update");
  touch(tx, { kind: "pipelines" });
  if (!run || run.state === "running") return;
  await cancelJobs(tx, runId, [jobId], opts.now ?? new Date());
  (opts.logger ?? silentLogger).debug({ runId, jobId }, "requeued job cancelled");
}

/** Refuses a result its node may not return: entities from a node that is not a source, or findings outside the entities from a source. */
function checkResult(registered: RegisteredNode, result: NodeOutput): void {
  if ((result.entities ?? []).length > 0 && !registered.source) {
    throw new InvalidResultError("only a source node returns entities");
  }
  if ((result.findings ?? []).length > 0 && registered.source) {
    throw new InvalidResultError("a source node returns findings only inside its entities");
  }
}

/** A finding with the entity it is stored on. */
interface Targeted {
  finding: Finding;
  on: EntityRef;
}

/** Each finding with its target: the run's entity when it has no subject, else the existing company its subject names; an invalid result when one has none. */
async function targets(p: Pass, findings: Finding[]): Promise<Targeted[]> {
  const ids = new Set<string>();
  const domains = new Set<string>();
  for (const { subject } of findings) {
    if (subject && "domain" in subject) domains.add(subject.domain);
    else if (subject?.type === "company") ids.add(subject.id);
  }
  const [byId, byDomain] = await Promise.all([
    ids.size === 0
      ? []
      : p.tx
          .select({ id: companies.id })
          .from(companies)
          .where(inArray(companies.id, [...ids])),
    domains.size === 0
      ? []
      : p.tx
          .select({ id: companies.id, domain: companies.domain })
          .from(companies)
          .where(inArray(companies.domain, [...domains])),
  ]);
  const known = new Set(byId.map((c) => c.id));
  const idOf = new Map(byDomain.map((c) => [c.domain, c.id]));
  const target = ({ subject }: Finding, i: number): EntityRef => {
    const refuse = (what: string) => new InvalidResultError(`finding ${i}: ${what}`);
    if (!subject) {
      if (!p.run.entity) throw refuse("no subject in a run without an entity");
      return p.run.entity;
    }
    if ("domain" in subject) {
      const id = idOf.get(subject.domain);
      if (!id) throw refuse(`no company ${subject.domain}`);
      return { type: "company", id };
    }
    if (subject.type !== "company" || !known.has(subject.id)) {
      throw refuse(`no company ${subject.type} ${subject.id}`);
    }
    return subject;
  };
  return findings.map((finding, i) => ({ finding, on: target(finding, i) }));
}

/** Checks a node's result, then stores its findings and admits its entities; returns the entities to deliver to its subscribers. */
async function record(p: Pass, node: DocNode, result: NodeOutput): Promise<EntityRef[]> {
  const registered = registeredNode(node.type);
  if (!registered) throw new Error(`node type ${node.type} is not registered`);
  checkResult(registered, result);
  await insertFindings(p, node.id, await targets(p, result.findings ?? []));
  const created = registered.source
    ? await admit(
        p.tx,
        { runId: p.run.id, nodeId: node.id, pipelineId: p.run.pipelineId },
        result.entities ?? [],
        {
          maxNew: registered.source.maxNew(registered.def.configSchema.parse(node.config)),
          knownFindings: !registered.source.skipKnownFindings,
          now: p.now,
          logger: p.logger,
        },
      )
    : [];
  return [...created, ...(result.emit ?? [])];
}

/** Starts a run of each subscriber of this node over each entity, subscribers and entities in id order. */
async function deliver(p: Pass, nodeId: string, refs: EntityRef[]): Promise<void> {
  if (refs.length === 0) return;
  const { run } = p;
  const subscribers = await p.tx
    .select({ pipelineId: pipelineSubscriptions.pipelineId, nodeId: pipelineSubscriptions.nodeId })
    .from(pipelineSubscriptions)
    .where(
      and(
        eq(pipelineSubscriptions.fromPipelineId, run.pipelineId),
        eq(pipelineSubscriptions.fromNodeId, nodeId),
      ),
    )
    .orderBy(pipelineSubscriptions.pipelineId, pipelineSubscriptions.nodeId);
  if (subscribers.length === 0) return;
  const entities = [...new Map(refs.map((r) => [`${r.type}:${r.id}`, r])).values()].sort((x, y) =>
    x.id < y.id ? -1 : x.id > y.id ? 1 : 0,
  );
  const from = { pipelineId: run.pipelineId, nodeId, runId: run.id };
  for (const subscriber of subscribers) {
    for (const entity of entities) {
      const trigger = { kind: "subscribe" as const, nodeId: subscriber.nodeId, from };
      const started = await startRun(
        p.tx,
        { pipelineId: subscriber.pipelineId, entity, trigger },
        { now: p.now, logger: p.logger },
      );
      p.logger.debug(
        {
          runId: run.id,
          nodeId,
          pipelineId: subscriber.pipelineId,
          entityId: entity.id,
          started,
        },
        "delivered",
      );
    }
  }
}

/** Stores each finding as step evidence on its target. */
async function insertFindings(p: Pass, nodeId: string, findings: Targeted[]): Promise<void> {
  if (findings.length === 0) return;
  const { run, now } = p;
  await p.tx.insert(evidence).values(
    findings.map(({ finding: f, on }) => ({
      entityType: on.type,
      entityId: on.id,
      kind: f.kind,
      value: f.value === null ? sql`'null'::jsonb` : f.value,
      sourceUrl: f.source.url,
      sourceQuote: f.source.quote,
      seenAt: new Date(f.seenAt),
      sourceKind: "step" as const,
      runId: run.id,
      nodeId,
      createdAt: now,
    })),
  );
}

function setNode(
  p: Pass,
  nodeId: string,
  set: Partial<typeof runNodes.$inferInsert> & { state: RunNodeState },
) {
  return p.tx
    .update(runNodes)
    .set(set)
    .where(and(eq(runNodes.runId, p.run.id), eq(runNodes.nodeId, nodeId)));
}

/** Runs every ready node until none is left, then ends the run when nothing is pending, queued or held. */
async function settle(p: Pass): Promise<void> {
  const { run } = p;
  const rows = await p.tx
    .select({ nodeId: runNodes.nodeId, state: runNodes.state, ports: runNodes.ports })
    .from(runNodes)
    .where(eq(runNodes.runId, run.id));
  const states = new Map<string, NodeState>(rows.map(({ nodeId, ...s }) => [nodeId, s]));
  const incoming = new Map<string, PipelineDoc["edges"]>();
  for (const e of run.doc.edges) incoming.set(e.to.node, [...(incoming.get(e.to.node) ?? []), e]);
  const settled = (id: string) => {
    const state = states.get(id)?.state;
    return state === "done" || state === "skipped";
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of run.doc.nodes) {
      if (states.get(node.id)?.state !== "pending") continue;
      const edges = incoming.get(node.id) ?? [];
      if (!edges.every((e) => settled(e.from.node))) continue;
      changed = true;
      const active =
        edges.length === 0 ||
        edges.some((e) => {
          const from = states.get(e.from.node);
          return from?.state === "done" && from.ports.includes(e.from.port);
        });
      if (!active) {
        await setNode(p, node.id, { state: "skipped", finishedAt: p.now });
        states.set(node.id, { state: "skipped", ports: [] });
        p.logger.debug({ runId: run.id, nodeId: node.id }, "node skipped");
        continue;
      }
      const executed = await guarded(p, node.id, (sp) => execute(sp, node));
      if (!executed) return;
      const { emit, ...state } = executed;
      states.set(node.id, state);
      await deliver(p, node.id, emit);
    }
  }
  const open = [...states.values()].some((s) => ["pending", "queued", "held"].includes(s.state));
  if (open) return;
  await p.tx.update(runs).set({ state: "done", finishedAt: p.now }).where(eq(runs.id, run.id));
  p.logger.debug({ runId: run.id }, "run done");
}

/** Settles a trigger node, holds a wait node, runs an inline node or queues a step node's job; returns its state and the entities to deliver. */
async function execute(p: Pass, node: DocNode): Promise<NodeState & { emit: EntityRef[] }> {
  const { run, now } = p;
  const registered = registeredNode(node.type);
  if (!registered) throw new Error(`node type ${node.type} is not registered`);
  const config = registered.def.configSchema.parse(node.config);
  if (registered.execution === "trigger") {
    if (node.id !== run.trigger.nodeId) {
      await setNode(p, node.id, { state: "skipped", finishedAt: now });
      return { state: "skipped", ports: [], emit: [] };
    }
    const ports = registered.def.outPorts(config);
    await setNode(p, node.id, { state: "done", ports, startedAt: now, finishedAt: now });
    return { state: "done", ports, emit: [] };
  }
  if (registered.execution === "wait") {
    await setNode(p, node.id, { state: "held", startedAt: now });
    p.logger.debug({ runId: run.id, nodeId: node.id }, "node held");
    return { state: "held", ports: [], emit: [] };
  }
  const ctx = context(p, node, config);
  if (registered.execution === "inline") {
    const out = await registered.run(ctx);
    const emit = await record(p, node, out).catch((err: unknown) => {
      throw err instanceof InvalidResultError ? new Error(err.message) : err;
    });
    await setNode(p, node.id, {
      state: "done",
      ports: out.ports,
      outcome: out.outcome,
      startedAt: now,
      finishedAt: now,
    });
    p.logger.debug({ runId: run.id, nodeId: node.id }, "node done");
    return { state: "done", ports: out.ports, emit };
  }
  const call = await registered.build(ctx);
  if (call === null) {
    const ports = registered.def.outPorts(config);
    await setNode(p, node.id, {
      state: "done",
      ports,
      outcome: DECLINED,
      startedAt: now,
      finishedAt: now,
    });
    p.logger.debug({ runId: run.id, nodeId: node.id }, "node declined");
    return { state: "done", ports, emit: [] };
  }
  const job = await enqueue(
    p.tx,
    "step",
    { runId: run.id, nodeId: node.id, call },
    { now, idempotencyKey: `step:${run.id}:${node.id}` },
  );
  await setNode(p, node.id, { state: "queued", jobId: job.id, startedAt: now });
  p.logger.debug({ runId: run.id, nodeId: node.id, jobId: job.id }, "node queued");
  return { state: "queued", ports: [], emit: [] };
}

function context(p: Pass, node: DocNode, config: unknown): NodeContext {
  const { run } = p;
  return {
    run: { id: run.id, pipelineId: run.pipelineId, versionId: run.versionId },
    now: p.now,
    entity: run.entity,
    trigger: run.trigger,
    node: { id: node.id, type: node.type, config },
    tx: p.tx,
    logger: p.logger,
    identity: async () => (run.entity ? identityOf(p.tx, run.entity) : null),
    view: async () => (run.entity ? currentView(p.tx, run.entity) : { entity: null, findings: {} }),
    results: () => upstreamResults(p, node.id),
  };
}

/** The domain and name of a company entity; null for any other entity or a missing company. */
async function identityOf(
  tx: Tx,
  entity: EntityRef,
): Promise<{ domain: string; name: string } | null> {
  if (entity.type !== "company") return null;
  const [row] = await tx
    .select({ domain: companies.domain, name: companies.name })
    .from(companies)
    .where(eq(companies.id, entity.id));
  return row ?? null;
}

/** Every node the given node is downstream of. */
function ancestors(doc: PipelineDoc, nodeId: string): string[] {
  const found = new Set<string>();
  const stack = [nodeId];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    for (const e of doc.edges) {
      if (e.to.node !== id || found.has(e.from.node)) continue;
      found.add(e.from.node);
      stack.push(e.from.node);
    }
  }
  return [...found];
}

/** The settled upstream nodes of this run with their types, ports, outcomes and the findings they stored about its entity. */
async function upstreamResults(p: Pass, nodeId: string): Promise<Record<string, NodeResult>> {
  const upstream = ancestors(p.run.doc, nodeId);
  if (upstream.length === 0) return {};
  const { entity } = p.run;
  const aboutEntity = entity
    ? and(eq(evidence.entityType, entity.type), eq(evidence.entityId, entity.id))
    : sql`false`;
  const rows = await p.tx
    .select({
      nodeId: runNodes.nodeId,
      ports: runNodes.ports,
      outcome: runNodes.outcome,
      findings: sql<NodeResult["findings"]>`coalesce(json_agg(json_build_object(
        'evidenceId', ${evidence.id}, 'kind', ${evidence.kind}, 'value', ${evidence.value},
        'source', json_strip_nulls(json_build_object('url', ${evidence.sourceUrl}, 'quote', ${evidence.sourceQuote})),
        'seenAt', to_char(${evidence.seenAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        ORDER BY ${evidence.createdAt}, ${evidence.id})
        FILTER (WHERE ${evidence.id} IS NOT NULL), '[]'::json)`,
    })
    .from(runNodes)
    .leftJoin(
      evidence,
      and(eq(evidence.runId, runNodes.runId), eq(evidence.nodeId, runNodes.nodeId), aboutEntity),
    )
    .where(
      and(
        eq(runNodes.runId, p.run.id),
        inArray(runNodes.nodeId, upstream),
        inArray(runNodes.state, ["done", "skipped"]),
      ),
    )
    .groupBy(runNodes.nodeId, runNodes.ports, runNodes.outcome);
  const typeOf = new Map(p.run.doc.nodes.map((n) => [n.id, n.type]));
  return Object.fromEntries(
    rows.map(({ nodeId: id, ports, outcome, findings }) => [
      id,
      { type: typeOf.get(id) ?? "", ports, outcome: outcome ?? null, findings },
    ]),
  );
}
