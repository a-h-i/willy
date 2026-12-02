import { z } from "zod";
import { noNul } from "./accounts";
import { type Capability, CapabilitySchema } from "./capabilities";
import { CandidateSchema } from "./companies";
import { DossierSchema, FitOutputSchema } from "./fits";
import { BasePromptSchema, type LlmTask, llmTaskRequirement, ResolvedLlmTaskSchema } from "./llm";
import { SourceConfigSchemas } from "./plugins";
import { PageKindSchema, SignalSchema } from "./signals";

const SignalsSchema = z.array(SignalSchema).max(500);

export const JobStatusSchema = z.enum(["queued", "leased", "done", "failed"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export interface JobDefinition<P, R> {
  type: string;
  payload: z.ZodType<P>;
  result: z.ZodType<R>;
  requires: Capability[];
  maxAttempts: number;
  /** The LLM task whose config the lease resolves and hands the worker. */
  llmTask?: LlmTask;
}

export function defineJob<P, R>(def: {
  type: string;
  payload: z.ZodType<P>;
  result: z.ZodType<R>;
  requires: Capability[];
  maxAttempts?: number;
  llmTask?: LlmTask;
}): JobDefinition<P, R> {
  const task = def.llmTask === undefined ? [] : [llmTaskRequirement(def.llmTask)];
  return {
    ...def,
    requires: [...def.requires, ...task, `job:${def.type}`],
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
  source_run: defineJob({
    type: "source_run",
    payload: z.discriminatedUnion("kind", [
      z.object({ sourceId: z.uuid(), kind: z.literal("yc"), config: SourceConfigSchemas.yc }),
      z.object({ sourceId: z.uuid(), kind: z.literal("hn"), config: SourceConfigSchemas.hn }),
      z.object({ sourceId: z.uuid(), kind: z.literal("list"), config: SourceConfigSchemas.list }),
    ]),
    result: z.object({ candidates: z.array(CandidateSchema) }),
    requires: ["net"],
  }),
  enrich_dns: defineJob({
    type: "enrich_dns",
    payload: z.object({ domain: z.string() }),
    result: z.object({ signals: SignalsSchema }),
    requires: ["tool:dnsx"],
  }),
  enrich_http: defineJob({
    type: "enrich_http",
    payload: z.object({ domain: z.string() }),
    result: z.object({ signals: SignalsSchema, finalUrl: z.string().nullable() }),
    requires: ["tool:httpx"],
  }),
  enrich_pages: defineJob({
    type: "enrich_pages",
    payload: z.object({ domain: z.string(), baseUrl: z.string() }),
    result: z.object({
      signals: SignalsSchema,
      pages: z
        .array(z.object({ url: z.string(), kind: PageKindSchema, text: z.string().max(50_000) }))
        .max(10),
      links: z.object({ careers: z.array(z.string()), github: z.array(z.string()) }),
    }),
    requires: ["tool:httpx", "tool:trafilatura"],
  }),
  enrich_subdomains: defineJob({
    type: "enrich_subdomains",
    payload: z.object({ domain: z.string() }),
    result: z.object({ signals: SignalsSchema }),
    requires: ["tool:subfinder", "tool:httpx"],
  }),
  enrich_jobs: defineJob({
    type: "enrich_jobs",
    payload: z.object({ domain: z.string(), name: z.string(), careersLinks: z.array(z.string()) }),
    result: z.object({ signals: SignalsSchema }),
    requires: ["net"],
  }),
  enrich_github: defineJob({
    type: "enrich_github",
    payload: z.object({ domain: z.string(), name: z.string(), githubLinks: z.array(z.string()) }),
    result: z.object({ signals: SignalsSchema }),
    requires: ["net", "cred:github"],
  }),
  qualify_fit: defineJob({
    type: "qualify_fit",
    payload: z.object({
      companyId: z.uuid(),
      serviceId: z.uuid(),
      service: z.object({
        name: z.string(),
        pitch: z.string(),
        targetSignals: z.array(z.string()),
        disqualifiers: z.array(z.string()),
      }),
      dossier: DossierSchema,
    }),
    result: FitOutputSchema.extend({
      citedRefs: z.array(z.string()),
      provider: ResolvedLlmTaskSchema.shape.provider,
      model: z.string(),
      promptVersion: z.string(),
      fragments: ResolvedLlmTaskSchema.shape.fragments,
    }),
    requires: [],
    llmTask: "qualify",
    maxAttempts: 3,
  }),
};

export type QualifyFitPayload = z.infer<typeof JOBS.qualify_fit.payload>;
export type QualifyFitResult = z.infer<typeof JOBS.qualify_fit.result>;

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
  prompts: z
    .array(BasePromptSchema)
    .max(10)
    .refine((ps) => new Set(ps.map((p) => p.task)).size === ps.length, "duplicate task")
    .default([]),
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
  llm: ResolvedLlmTaskSchema.optional(),
});
export type ClaimedJob = z.infer<typeof ClaimedJobSchema>;

export const ResultRequestSchema = z.object({ leaseToken: z.uuid(), result: z.unknown() });
export type ResultRequest = z.infer<typeof ResultRequestSchema>;

export const FailRequestSchema = z.object({ leaseToken: z.uuid(), error: z.string().max(2000) });
export type FailRequest = z.infer<typeof FailRequestSchema>;

export const ReleaseRequestSchema = z.object({
  leaseToken: z.uuid(),
  reason: z.string().trim().min(1).max(200).check(noNul),
});
export type ReleaseRequest = z.infer<typeof ReleaseRequestSchema>;

export const HeartbeatResponseSchema = z.object({ leaseSeconds: z.number().int().positive() });
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>;

export const HeartbeatRequestSchema = z.object({ leaseToken: z.uuid() });
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;
