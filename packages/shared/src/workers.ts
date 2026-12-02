import { z } from "zod";
import { noNul } from "./accounts";
import { CapabilitySchema } from "./capabilities";
import { IssueLevelSchema } from "./issues";
import { BasePromptSchema } from "./llm";
import { SessionLaneSchema } from "./protocol";

/** A live session of a worker token, as the dashboard lists it. */
export const WorkerSessionSchema = z.object({
  id: z.uuid(),
  instance: z.string(),
  buildVersion: z.string(),
  protocolVersion: z.number().int(),
  createdAt: z.iso.datetime(),
  lastHeartbeatAt: z.iso.datetime(),
  capabilities: z.array(CapabilitySchema),
  lanes: z.array(SessionLaneSchema),
  prompts: z.array(BasePromptSchema),
  running: z.number().int().nonnegative(),
});
export type WorkerSessionInfo = z.infer<typeof WorkerSessionSchema>;

/** A worker token; `active` when it has a live session. */
export const WorkerSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  active: z.boolean(),
  sessions: z.array(WorkerSessionSchema),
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
