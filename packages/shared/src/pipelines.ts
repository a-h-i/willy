import { z } from "zod";
import { pageSchema } from "./pagination";

/** A source run and how far the companies it created have come. */
export const PipelineSchema = z.object({
  runId: z.uuid(),
  source: z.string(),
  startedAt: z.iso.datetime(),
  stages: z.object({
    admitted: z.number().int(),
    enriching: z.number().int(),
    settled: z.number().int(),
    fitted: z.number().int(),
    ready: z.number().int(),
  }),
  etaSeconds: z.number().nullable(),
});
export type Pipeline = z.infer<typeof PipelineSchema>;

export const PipelinePageSchema = pageSchema(PipelineSchema).extend({
  totals: z.object({ fitting: z.number().int(), activeRuns: z.number().int() }),
});
export type PipelinePage = z.infer<typeof PipelinePageSchema>;

const QueueGroupSchema = z.object({
  key: z.string(),
  label: z.string(),
  waiting: z.number().int(),
  running: z.number().int(),
});

const QueueStageSchema = z.object({
  waiting: z.number().int(),
  running: z.number().int(),
  oldestWaitingSince: z.iso.datetime().nullable(),
  groups: z.array(QueueGroupSchema),
});
export type QueueStage = z.infer<typeof QueueStageSchema>;

/** The job queue by pipeline stage, and the leads waiting for review. */
export const QueueStagesSchema = z.object({
  stages: z.object({ ingest: QueueStageSchema, enrich: QueueStageSchema, fit: QueueStageSchema }),
  ready: z.number().int(),
  reevaluation: z.object({
    waiting: z.number().int(),
    oldestWaitingSince: z.iso.datetime().nullable(),
  }),
});
export type QueueStages = z.infer<typeof QueueStagesSchema>;
