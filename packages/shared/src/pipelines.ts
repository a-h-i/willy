import { z } from "zod";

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
