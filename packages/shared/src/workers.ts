import { z } from "zod";
import { noNul } from "./accounts";
import { CapabilitySchema } from "./capabilities";
import { IssueLevelSchema } from "./issues";
import { BasePromptSchema } from "./llm";

/** How long after its last request a worker still counts as active. */
export const ACTIVE_WORKER_MS = 10 * 60_000;

/** True when the worker is not revoked and was seen within ACTIVE_WORKER_MS of `now`. */
export const isWorkerActive = (
  worker: { lastSeenAt: Date | null; revokedAt: Date | null },
  now: Date,
) =>
  !worker.revokedAt &&
  worker.lastSeenAt !== null &&
  worker.lastSeenAt.getTime() > now.getTime() - ACTIVE_WORKER_MS;

export const WorkerSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  active: z.boolean(),
  capabilities: z.array(CapabilitySchema),
  prompts: z.array(BasePromptSchema),
});
export type WorkerInfo = z.infer<typeof WorkerSchema>;

export const WORKER_REPORT_MAX_MESSAGE = 500;

export const WorkerReportKindSchema = z.enum([
  "tool_missing",
  "llm_unreachable",
  "no_llm_models",
  "quota_exhausted",
]);
export type WorkerReportKind = z.infer<typeof WorkerReportKindSchema>;

/** A problem a worker found about itself, sent to the API with its token. */
export const WorkerReportSchema = z.object({
  level: IssueLevelSchema,
  kind: WorkerReportKindSchema,
  capability: CapabilitySchema.optional(),
  message: z.string().trim().min(1).max(WORKER_REPORT_MAX_MESSAGE),
});
export type WorkerReport = z.infer<typeof WorkerReportSchema>;

export const WORKER_NAME_MAX = 60;

export const NewWorkerSchema = z.object({
  name: z.string().trim().min(1).max(WORKER_NAME_MAX).check(noNul),
});
export type NewWorker = z.infer<typeof NewWorkerSchema>;

/** A new worker with its token, shown once. */
export const WorkerTokenSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  token: z.string(),
  createdAt: z.iso.datetime(),
});
export type WorkerToken = z.infer<typeof WorkerTokenSchema>;
