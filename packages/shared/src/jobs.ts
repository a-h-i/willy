import { z } from "zod";
import { noNul } from "./accounts";
import type { Capability } from "./capabilities";
import { type StepResult, StepResultSchema } from "./engine/findings";
import { type StepJobPayload, StepJobPayloadSchema } from "./engine/steps";
import { LlmRequestSchema } from "./llm";

export const JobStatusSchema = z.enum(["queued", "leased", "done", "failed"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export interface JobDefinition<P, R> {
  type: string;
  payload: z.ZodType<P>;
  result: z.ZodType<R>;
  requires: Capability[];
  maxAttempts: number;
}

export function defineJob<P, R>(def: {
  type: string;
  payload: z.ZodType<P>;
  result: z.ZodType<R>;
  requires: Capability[];
  maxAttempts?: number;
}): JobDefinition<P, R> {
  return {
    ...def,
    requires: [...def.requires, `job:${def.type}`],
    maxAttempts: def.maxAttempts ?? 5,
  };
}

export const JOBS = {
  ping: defineJob({
    type: "ping",
    payload: z.object({ message: z.string() }),
    result: z.object({ echoed: z.string(), at: z.string() }),
    requires: [],
  }),
  /** A tool call a pipeline node runs; its enqueue requires the tool's capability. */
  step: {
    type: "step",
    payload: StepJobPayloadSchema,
    result: StepResultSchema,
    requires: [],
    maxAttempts: 3,
  } satisfies JobDefinition<StepJobPayload, StepResult>,
};

export type JobType = keyof typeof JOBS;

export function jobDefinition(type: string): JobDefinition<unknown, unknown> | undefined {
  return Object.hasOwn(JOBS, type)
    ? (JOBS[type as JobType] as JobDefinition<unknown, unknown>)
    : undefined;
}

export const ClaimedJobSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  payload: z.unknown(),
  leaseToken: z.uuid(),
  leaseExpiresAt: z.iso.datetime(),
  leaseSeconds: z.number().int().positive(),
  attempt: z.number().int(),
  llm: LlmRequestSchema.optional(),
});
export type ClaimedJob = z.infer<typeof ClaimedJobSchema>;

export const ResultRequestSchema = z.object({ leaseToken: z.uuid(), result: z.unknown() });
export type ResultRequest = z.infer<typeof ResultRequestSchema>;

/** An attempt's failure; `retryAt` asks for the retry no sooner than then, and `final` ends the job with no retry. */
export const FailRequestSchema = z.object({
  leaseToken: z.uuid(),
  error: z.string().max(2000),
  retryAt: z.iso.datetime().optional(),
  final: z.boolean().optional(),
});
export type FailRequest = z.infer<typeof FailRequestSchema>;

export const ReleaseRequestSchema = z.object({
  leaseToken: z.uuid(),
  reason: z.string().trim().min(1).max(200).check(noNul),
});
export type ReleaseRequest = z.infer<typeof ReleaseRequestSchema>;
