import type { EntityRef, Finding, JsonValue, StepCall } from "@willy/shared/engine";

/** What started a run. */
export type RunTrigger = { kind: "click"; userId: string };

/** The current finding of one kind about an entity. */
export interface ViewFinding {
  evidenceId: string;
  value: JsonValue;
  source: { url: string; quote?: string };
  seenAt: string;
  sourceKind: "step" | "user";
}

/** An entity's current findings, one per kind. */
export interface EntityView {
  entity: EntityRef;
  findings: Record<string, ViewFinding>;
}

/** A settled node's taken out ports and the findings it stored in this run. */
export interface NodeResult {
  ports: string[];
  findings: Omit<Finding, "subject">[];
}

/** What a node executor sees: its run, entity, node and lazy reads of the view and upstream results. */
export interface NodeContext<C = unknown> {
  run: { id: string; pipelineId: string; versionId: string };
  entity: EntityRef;
  node: { id: string; type: string; config: C };
  view(): Promise<EntityView>;
  results(): Promise<Record<string, NodeResult>>;
}

/** Runs an inline node: the out ports it takes and any findings it makes. */
export type InlineExecutor<C = unknown> = (
  ctx: NodeContext<C>,
) => Promise<{ ports: string[]; findings?: Omit<Finding, "subject">[] }>;

/** Builds the call a step node's job makes. */
export type StepBuilder<C = unknown> = (ctx: NodeContext<C>) => Promise<StepCall>;
