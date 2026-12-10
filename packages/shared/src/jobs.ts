import { z } from "zod";
import type { Capability } from "./capabilities";
import { type StepResult, StepResultSchema } from "./engine/findings";
import { type StepJobPayload, StepJobPayloadSchema } from "./engine/steps";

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
