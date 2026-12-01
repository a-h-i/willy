import { z } from "zod";
import { CapabilitySchema } from "./capabilities";
import { BasePromptSchema } from "./llm";

export const CreateWorkerBodySchema = z.object({ name: z.string().trim().min(1).max(100) });
export type CreateWorkerBody = z.infer<typeof CreateWorkerBodySchema>;

export const WorkerTokenCreatedSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  token: z.string(),
  createdAt: z.iso.datetime(),
});
export type WorkerTokenCreated = z.infer<typeof WorkerTokenCreatedSchema>;

export const WorkerSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  capabilities: z.array(CapabilitySchema),
  prompts: z.array(BasePromptSchema),
});
export type WorkerInfo = z.infer<typeof WorkerSchema>;
