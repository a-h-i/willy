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
