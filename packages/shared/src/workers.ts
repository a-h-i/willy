import { z } from "zod";
import { CapabilitySchema } from "./capabilities";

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
});
export type WorkerInfo = z.infer<typeof WorkerSchema>;
