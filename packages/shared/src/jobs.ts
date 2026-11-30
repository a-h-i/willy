import { z } from "zod";
import { type Capability, CapabilitySchema } from "./capabilities";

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
  echo_llm: defineJob({
    type: "echo_llm",
    payload: z.object({ prompt: z.string() }),
    result: z.object({ text: z.string() }),
    requires: ["llm:ollama"],
  }),
};

export type JobType = keyof typeof JOBS;

export function jobDefinition(type: string): JobDefinition<unknown, unknown> | undefined {
  return Object.hasOwn(JOBS, type)
    ? (JOBS[type as JobType] as JobDefinition<unknown, unknown>)
    : undefined;
}

export const ClaimRequestSchema = z.object({
  capabilities: z.array(CapabilitySchema),
  max: z.number().int().min(1).max(10),
  waitSeconds: z.number().int().min(0).max(30),
});
export type ClaimRequest = z.infer<typeof ClaimRequestSchema>;

export const ClaimedJobSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  payload: z.unknown(),
  leaseToken: z.uuid(),
  leaseExpiresAt: z.iso.datetime(),
  leaseSeconds: z.number().int().positive(),
  attempt: z.number().int(),
});
export type ClaimedJob = z.infer<typeof ClaimedJobSchema>;

export const ResultRequestSchema = z.object({ leaseToken: z.uuid(), result: z.unknown() });
export type ResultRequest = z.infer<typeof ResultRequestSchema>;

export const FailRequestSchema = z.object({ leaseToken: z.uuid(), error: z.string().max(2000) });
export type FailRequest = z.infer<typeof FailRequestSchema>;

export const HeartbeatResponseSchema = z.object({ leaseSeconds: z.number().int().positive() });
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>;

export const HeartbeatRequestSchema = z.object({ leaseToken: z.uuid() });
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;
