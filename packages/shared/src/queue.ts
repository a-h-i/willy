import { z } from "zod";

/** The queued and leased jobs of one type and requirement set, and whether a live worker could claim them. */
const QueueGroupSchema = z.object({
  type: z.string(),
  requires: z.array(z.string()),
  requiresAny: z.array(z.string()),
  waiting: z.number().int(),
  running: z.number().int(),
  offered: z.boolean(),
});
export type QueueGroup = z.infer<typeof QueueGroupSchema>;

/** The job queue per requirement set, most waiting first. */
export const QueueViewSchema = z.object({ groups: z.array(QueueGroupSchema) });
export type QueueView = z.infer<typeof QueueViewSchema>;
