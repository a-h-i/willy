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
