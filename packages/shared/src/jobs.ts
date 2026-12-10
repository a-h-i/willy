import { z } from "zod";
import type { Capability } from "./capabilities";
import { StepResultSchema } from "./engine/findings";
import { StepJobPayloadSchema, toolCapability } from "./engine/steps";

export const JobStatusSchema = z.enum(["queued", "leased", "done", "failed"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/** What a job's payload asks of a worker: every capability in `all`, and the first of `any` the claim offers. */
export interface JobRequirements {
  all: Capability[];
  any: Capability[];
}

export interface JobDefinition<P, R> {
  type: string;
  payload: z.ZodType<P>;
  result: z.ZodType<R>;
  requires: Capability[];
  /** Requirements derived from the payload, on top of `requires`. */
  requirements?: (payload: P) => JobRequirements;
  maxAttempts: number;
}

/** Defines a job; one without `requirements` also requires `job:<type>`. */
export function defineJob<P, R>(def: {
  type: string;
  payload: z.ZodType<P>;
  result: z.ZodType<R>;
  requires: Capability[];
  requirements?: (payload: P) => JobRequirements;
  maxAttempts?: number;
}): JobDefinition<P, R> {
  return {
    ...def,
    requires: def.requirements ? def.requires : [...def.requires, `job:${def.type}`],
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
  /** A pipeline node's step: a tool call requires its tool, an LLM call takes the first of its connectors a claim offers. */
  step: defineJob({
    type: "step",
    payload: StepJobPayloadSchema,
    result: StepResultSchema,
    requires: [],
    maxAttempts: 3,
    requirements: ({ call }) =>
      call.kind === "tool"
        ? { all: [toolCapability(call.tool)], any: [] }
        : { all: [], any: call.connectors },
  }),
};

export type JobType = keyof typeof JOBS;

export function jobDefinition(type: string): JobDefinition<unknown, unknown> | undefined {
  return Object.hasOwn(JOBS, type)
    ? (JOBS[type as JobType] as JobDefinition<unknown, unknown>)
    : undefined;
}
