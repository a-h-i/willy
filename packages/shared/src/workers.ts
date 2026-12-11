import { z } from "zod";
import { noNul } from "./accounts";
import { SessionLaneSchema } from "./engine/protocol";
import { ToolDeclarationSchema } from "./engine/steps";

/** A live session of a worker token, as the dashboard lists it. */
export const WorkerSessionSchema = z.object({
  id: z.uuid(),
  instance: z.string(),
  buildVersion: z.string(),
  protocolVersion: z.number().int(),
  createdAt: z.iso.datetime(),
  lastHeartbeatAt: z.iso.datetime(),
  lanes: z.array(SessionLaneSchema),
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

/** What an offered capability is: a tool a worker runs, or a connector to a model. */
export const OfferedKindSchema = z.enum(["tool", "connector"]);
export type OfferedKind = z.infer<typeof OfferedKindSchema>;

/** The kind of an offered `tool:*` or `llm:*` capability. */
export const offeredKind = (capability: string): OfferedKind =>
  capability.startsWith("tool:") ? "tool" : "connector";

/** A tool or model some worker has offered; `live` when a live session offers it now. */
export const OfferedCapabilitySchema = z.object({
  capability: z.string(),
  kind: OfferedKindSchema,
  tool: ToolDeclarationSchema.nullable(),
  live: z.boolean(),
  lastOfferedAt: z.iso.datetime(),
});
export type OfferedCapability = z.infer<typeof OfferedCapabilitySchema>;
