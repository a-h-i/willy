import { z } from "zod";
import { PipelineDocSchema } from "./pipeline";

const NameSchema = z.string().trim().min(1).max(100);

/** A company, the only entity a run starts on today. */
export const RunEntitySchema = z.object({ type: z.literal("company"), id: z.uuid() });
export type RunEntity = z.infer<typeof RunEntitySchema>;

/** A pipeline save: its name and its graph; the node types are checked by the API. */
export const SavePipelineRequestSchema = z.object({ name: NameSchema, doc: PipelineDocSchema });
export type SavePipelineRequest = z.infer<typeof SavePipelineRequestSchema>;

/** A pipeline in the list: its latest version. */
export const PipelineSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  version: z.number().int(),
  updatedAt: z.iso.datetime(),
});
export type PipelineSummary = z.infer<typeof PipelineSummarySchema>;

/** A pipeline with its latest version's graph and the versions it has had, newest first. */
export const PipelineDetailSchema = PipelineSummarySchema.extend({
  doc: PipelineDocSchema,
  versions: z.array(z.object({ version: z.number().int(), createdAt: z.iso.datetime() })),
});
export type PipelineDetail = z.infer<typeof PipelineDetailSchema>;

/** A run started by a click. */
export const StartRunRequestSchema = z.object({ entity: RunEntitySchema });
export const StartedRunSchema = z.object({ runId: z.uuid() });

const EntityTypeParamSchema = z.literal("company");

/** The entity a timeline, view or evidence route is about. */
export const EntityParamsSchema = z.object({ type: EntityTypeParamSchema, id: z.uuid() });

export const RunStateViewSchema = z.enum(["queued", "waiting", "running", "done", "stopped"]);
export type RunStateView = z.infer<typeof RunStateViewSchema>;

/** One node of a run: its stored state, out ports, timings, error, evidence count and, while its job waits for a worker, why. */
export const RunNodeViewSchema = z.object({
  nodeId: z.string(),
  state: z.enum(["pending", "queued", "done", "skipped", "failed"]),
  ports: z.array(z.string()),
  error: z.string().nullable(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  evidenceCount: z.number().int(),
  waitReason: z.string().nullable(),
});
export type RunNodeView = z.infer<typeof RunNodeViewSchema>;

/** A run on the entity timeline; `queued` and `waiting` are read from its jobs, not stored. */
export const RunViewSchema = z.object({
  id: z.uuid(),
  pipelineId: z.uuid(),
  version: z.number().int(),
  state: RunStateViewSchema,
  reason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  nodes: z.array(RunNodeViewSchema),
});
export type RunView = z.infer<typeof RunViewSchema>;
