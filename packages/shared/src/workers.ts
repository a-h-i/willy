import { z } from "zod";
import { CapabilitySchema } from "./capabilities";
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
