import type { EntityRef, Finding, JsonValue, NewEntity, StepCall } from "@willy/shared/engine";
import type { Logger } from "@willy/shared/log";
import type { Tx } from "../jobs/queue";

/** Where a subscribed run's entity came from: the emitting pipeline, node and run. */
export interface TriggerSource {
  pipelineId: string;
  nodeId: string;
  runId: string;
}

/** What a caller starts a run with; a cron or subscription names its trigger node. */
export type TriggerRequest =
  | { kind: "click"; userId: string; input?: JsonValue }
  | { kind: "cron"; nodeId: string }
  | { kind: "subscribe"; nodeId: string; from: TriggerSource };

/** What started a run, with the trigger node it fired; a click has none in a pipeline without trigger nodes. */
export type RunTrigger =
  | { kind: "click"; nodeId?: string; userId: string; input?: JsonValue }
  | { kind: "cron"; nodeId: string }
  | { kind: "subscribe"; nodeId: string; from: TriggerSource };

/** The current finding of one kind about an entity; a person's finding may have no URL. */
export interface ViewFinding {
  evidenceId: string;
  value: JsonValue;
  source: { url?: string; quote?: string };
  seenAt: string;
  sourceKind: "step" | "user";
}

/** An entity's current findings, one per kind. */
export interface EntityView {
  entity: EntityRef;
  findings: Record<string, ViewFinding>;
}

/** A settled node's type, taken out ports, outcome (null when it has none) and the findings it stored in this run with their evidence ids. */
export interface NodeResult {
  type: string;
  ports: string[];
  outcome: JsonValue | null;
  findings: (Omit<Finding, "subject"> & { evidenceId: string })[];
}

/** What a node executor sees: its run, the pass's time, entity (none in a run without one), trigger, node and lazy reads of the entity's identity, the view and upstream results. */
export interface NodeContext<C = unknown> {
  run: { id: string; pipelineId: string; versionId: string };
  now: Date;
  entity: EntityRef | null;
  trigger: RunTrigger;
  node: { id: string; type: string; config: C };
  /** The pass's transaction: node types read and write their own tables through it; the engine writes its own. */
  tx: Tx;
  logger: Logger;
  identity(): Promise<{ domain: string; name: string } | null>;
  view(): Promise<{ entity: EntityRef | null; findings: EntityView["findings"] }>;
  results(): Promise<Record<string, NodeResult>>;
}

/** An inline node's result: the out ports it takes, its derived outcome, its findings, the entities it found and the entities it emits. */
export interface InlineResult {
  ports: string[];
  outcome?: JsonValue;
  findings?: Omit<Finding, "subject">[];
  entities?: NewEntity[];
  emit?: EntityRef[];
}

/** Runs an inline node. */
export type InlineExecutor<C = unknown> = (ctx: NodeContext<C>) => Promise<InlineResult>;

/** Builds the call a step node's job makes; null settles the node done with its out ports and no job. */
export type StepBuilder<C = unknown> = (ctx: NodeContext<C>) => Promise<StepCall | null>;
