import { z } from "zod";
import { pageSchema } from "../pagination";
import { EntityRefSchema, FindingSchema, type JsonValue, JsonValueSchema } from "./findings";
import { NodeIdSchema, PipelineDocSchema } from "./pipeline";

/** A pipeline's name. */
export const PipelineNameSchema = z
  .string()
  .trim()
  .min(1, "The name is required.")
  .max(100, "The name is at most 100 characters.");

/** A company, the only entity a run starts on today. */
export const RunEntitySchema = z.object({ type: z.literal("company"), id: z.uuid() });
export type RunEntity = z.infer<typeof RunEntitySchema>;

/** A pipeline save: its name and its graph; the node types are checked by the API. */
export const SavePipelineRequestSchema = z.object({
  name: PipelineNameSchema,
  doc: PipelineDocSchema,
  /** The version the draft started from. */
  basedOn: z.number().int().min(1).optional(),
});
export type SavePipelineRequest = z.infer<typeof SavePipelineRequestSchema>;

/** A version number in a path or query: a positive Postgres integer. */
const VersionNumberSchema = z.coerce.number().int().min(1).max(2_147_483_647);

/** A pipeline in the list: its latest version. */
export const PipelineSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  version: z.number().int(),
  updatedAt: z.iso.datetime(),
});
export type PipelineSummary = z.infer<typeof PipelineSummarySchema>;

/** A pipeline in the list: its latest version, the seed it came from if one did, and how many of its runs are in flight and waiting for a worker or held for a person. */
export const PipelineListItemSchema = PipelineSummarySchema.extend({
  seed: z.string().optional(),
  runs: z.object({ active: z.number().int(), waiting: z.number().int() }),
});
export type PipelineListItem = z.infer<typeof PipelineListItemSchema>;

/** A pipeline with its latest version's graph and the versions it has had, newest first. */
export const PipelineDetailSchema = PipelineSummarySchema.extend({
  doc: PipelineDocSchema,
  versions: z.array(z.object({ version: z.number().int(), createdAt: z.iso.datetime() })),
});
export type PipelineDetail = z.infer<typeof PipelineDetailSchema>;

/** One saved version of a pipeline: its number, when it was saved and its graph. */
export const PipelineVersionSchema = z.object({
  version: z.number().int(),
  createdAt: z.iso.datetime(),
  doc: PipelineDocSchema,
});
export type PipelineVersion = z.infer<typeof PipelineVersionSchema>;

/** The pipeline and version number a version read names. */
export const PipelineVersionParamsSchema = z.object({
  id: z.uuid(),
  version: VersionNumberSchema,
});

/** A run started by a click, on an entity or, for a pipeline that finds entities, on none. */
export const StartRunRequestSchema = z.object({ entity: RunEntitySchema.optional() });
export const StartedRunSchema = z.object({ runId: z.uuid() });

const EntityTypeParamSchema = z.literal("company");

/** The entity a timeline, view or evidence route is about. */
export const EntityParamsSchema = z.object({ type: EntityTypeParamSchema, id: z.uuid() });

/** How many of an entity's newest runs the timeline returns. */
export const TimelineQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const RunStateViewSchema = z.enum(["queued", "waiting", "running", "done", "stopped"]);
export type RunStateView = z.infer<typeof RunStateViewSchema>;

/** One node of a run: its stored state (`running` while a worker holds its job), out ports, timings, error, evidence count, while its job waits for a worker or it is held for a person, why, and while held, the question it asks. */
export const RunNodeViewSchema = z.object({
  nodeId: z.string(),
  state: z.enum(["pending", "queued", "running", "held", "done", "skipped", "failed"]),
  ports: z.array(z.string()),
  error: z.string().nullable(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  evidenceCount: z.number().int(),
  waitReason: z.string().nullable(),
  question: z.string().nullable(),
});
export type RunNodeView = z.infer<typeof RunNodeViewSchema>;

/** The company a run is on, or a piece of evidence is about. */
export const RunEntityViewSchema = z.object({
  type: z.literal("company"),
  id: z.uuid(),
  name: z.string(),
});
export type RunEntityView = z.infer<typeof RunEntityViewSchema>;

/** A run in a list or timeline; `queued` and `waiting` are read from its jobs and held nodes, not stored. */
export const RunViewSchema = z.object({
  id: z.uuid(),
  pipelineId: z.uuid(),
  pipelineName: z.string(),
  version: z.number().int(),
  trigger: z.enum(["click", "cron", "subscribe"]),
  /** The pipeline whose output started a subscribed run. */
  startedBy: z.object({ pipelineId: z.uuid(), name: z.string() }).nullable(),
  entity: RunEntityViewSchema.nullable(),
  state: RunStateViewSchema,
  reason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  nodes: z.array(RunNodeViewSchema),
});
export type RunView = z.infer<typeof RunViewSchema>;

/** A node's state in a run list or count: the stored states, with `queued` split into takeable, `waiting` and `running`. */
export const NodeStateFilterSchema = z.enum([
  "pending",
  "queued",
  "waiting",
  "running",
  "done",
  "skipped",
  "failed",
]);
export type NodeStateFilter = z.infer<typeof NodeStateFilterSchema>;

/** A page of a pipeline's runs, optionally of one version or of those whose node is in a state. */
export const PipelineRunsQuerySchema = z
  .object({
    version: VersionNumberSchema.optional(),
    node: NodeIdSchema.optional(),
    nodeState: NodeStateFilterSchema.optional(),
    cursor: z.string().min(1).max(600).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine((q) => q.nodeState === undefined || q.node !== undefined, {
    path: ["nodeState"],
    message: "needs a node",
  });
export type PipelineRunsQuery = z.infer<typeof PipelineRunsQuerySchema>;

export const PipelineRunsPageSchema = pageSchema(RunViewSchema);
export type PipelineRunsPage = z.infer<typeof PipelineRunsPageSchema>;

/** A finding a node stored, with the company it is about. */
export const RunEvidenceSchema = z.object({
  id: z.uuid(),
  entity: RunEntityViewSchema,
  kind: z.string(),
  value: JsonValueSchema,
  source: z.object({ url: z.string(), quote: z.string().optional() }),
  seenAt: z.iso.datetime(),
});
export type RunEvidence = z.infer<typeof RunEvidenceSchema>;

/** A decided approval as its run shows it: the decision, its note, the decider's name, when and through which surface. */
export const ApprovalDecisionViewSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().nullable(),
  by: z.string().nullable(),
  at: z.iso.datetime(),
  via: z.enum(["dashboard", "mcp"]),
});
export type ApprovalDecisionView = z.infer<typeof ApprovalDecisionViewSchema>;

/** A node of one run: its job's attempts, connector and usage, what a source admitted, an approval's decision, and its first 50 findings (`evidenceCount` is all of them). */
export const RunDetailNodeSchema = RunNodeViewSchema.extend({
  decision: ApprovalDecisionViewSchema.nullable(),
  attempts: z.number().int().nullable(),
  connector: z.string().nullable(),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      seconds: z.number().optional(),
    })
    .nullable(),
  admitted: z
    .object({ created: z.number().int(), blocklisted: z.number().int(), known: z.number().int() })
    .nullable(),
  evidence: z.array(RunEvidenceSchema),
});
export type RunDetailNode = z.infer<typeof RunDetailNodeSchema>;

/** One run with its nodes' results. */
export const RunDetailSchema = RunViewSchema.extend({ nodes: z.array(RunDetailNodeSchema) });
export type RunDetail = z.infer<typeof RunDetailSchema>;

/** A value a person may enter: any JSON value but null. */
export const UserFindingValueSchema = JsonValueSchema.refine(
  (value): value is Exclude<JsonValue, null> => value !== null,
  "must not be null",
);

/** A finding a person enters about an entity: no seen time and no subject, a value that is not null, and a source that may lack its URL or be left out. */
export const UserFindingRequestSchema = FindingSchema.omit({ seenAt: true, subject: true }).extend({
  value: UserFindingValueSchema,
  source: FindingSchema.shape.source.partial({ url: true }).optional(),
});
export type UserFindingRequest = z.infer<typeof UserFindingRequestSchema>;

export const UserFindingCreatedSchema = z.object({ evidenceId: z.uuid() });

/** The current finding of one kind about an entity; a person's finding may have no URL. */
export const ViewFindingSchema = z.object({
  evidenceId: z.uuid(),
  value: JsonValueSchema,
  source: z.object({ url: z.string().optional(), quote: z.string().optional() }),
  seenAt: z.iso.datetime(),
  sourceKind: z.enum(["step", "user"]),
});
export type ViewFindingView = z.infer<typeof ViewFindingSchema>;

/** A finding as the facts of an entity show it: the kind it is stored under and who entered it, when a person did. */
export const FactFindingSchema = ViewFindingSchema.extend({
  kind: z.string(),
  by: z.object({ id: z.uuid(), name: z.string() }).nullable(),
});
export type FactFinding = z.infer<typeof FactFindingSchema>;

/** What is held about an entity, one row per kind a fit reads in kind order: whether its value combines several findings, the current finding, if any, and the flagged ones, newest first. */
export const EntityFactsSchema = z.object({
  facts: z.array(
    z.object({
      kind: z.string(),
      combined: z.boolean(),
      current: FactFindingSchema.nullable(),
      flagged: z.array(FactFindingSchema),
    }),
  ),
});
export type EntityFacts = z.infer<typeof EntityFactsSchema>;

/** An entity's current findings, one per kind. */
export const EntityViewSchema = z.object({
  entity: EntityRefSchema,
  findings: z.record(z.string(), ViewFindingSchema),
});
export type EntityViewResponse = z.infer<typeof EntityViewSchema>;

/** The version a counts request reads; the latest when left out. */
export const CountsQuerySchema = z.object({ version: VersionNumberSchema.optional() });

/** How many runs have a node in each state; `queued` is takeable, `waiting` is queued with no live session to take it or held for a person, `running` is held by a worker. */
export const NodeCountsSchema = z.object({
  pending: z.number().int(),
  queued: z.number().int(),
  waiting: z.number().int(),
  running: z.number().int(),
  done: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
});

/** One version's nodes in flow order, each with its run counts and why its waiting runs wait (a job without a worker, or held for a person), and the pipeline's versions with runs in flight, newest first. */
export const PipelineCountsSchema = z.object({
  version: z.number().int(),
  active: z.array(z.object({ version: z.number().int(), runs: z.number().int() })),
  nodes: z.array(
    z.object({
      nodeId: z.string(),
      type: z.string(),
      counts: NodeCountsSchema,
      waitReasons: z.array(z.string()),
    }),
  ),
});
export type PipelineCounts = z.infer<typeof PipelineCountsSchema>;

/** A person's decision on a held approval, with an optional note. */
export const ApprovalDecisionRequestSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().trim().max(1000).optional(),
});
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequestSchema>;

/** What a decision records as its approval node's outcome: who decided, when and through which surface. */
export const ApprovalOutcomeSchema = ApprovalDecisionViewSchema.extend({ by: z.uuid() });
export type ApprovalOutcome = z.infer<typeof ApprovalOutcomeSchema>;

/** An approval node held in a running run: its question, the run's pipeline and company, and since when it is held. */
export const ApprovalSchema = z.object({
  runId: z.uuid(),
  nodeId: z.string(),
  question: z.string(),
  pipelineId: z.uuid(),
  pipelineName: z.string(),
  version: z.number().int(),
  entity: RunEntityViewSchema.nullable(),
  heldSince: z.iso.datetime(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

/** Narrows the approvals listed to one run's, or to one node of it. */
export const ApprovalsQuerySchema = z
  .object({ runId: z.uuid().optional(), nodeId: z.string().min(1).max(100).optional() })
  .refine((q) => q.nodeId === undefined || q.runId !== undefined, {
    path: ["nodeId"],
    message: "nodeId needs runId",
  });
export type ApprovalsQuery = z.infer<typeof ApprovalsQuerySchema>;

/** The oldest pending approvals, and how many are pending in all. */
export const ApprovalsSchema = z.object({
  items: z.array(ApprovalSchema),
  total: z.number().int(),
});
export type Approvals = z.infer<typeof ApprovalsSchema>;
