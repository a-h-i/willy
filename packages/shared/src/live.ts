import { z } from "zod";
import { LogItemSchema } from "./entries";
import { IssuePageSchema } from "./issues";
import { LeadCardSchema, LeadDetailSchema } from "./leads";
import { PipelinePageSchema, QueueStagesSchema } from "./pipelines";
import { SourceViewSchema } from "./views";
import { WorkerSchema } from "./workers";

/** The NATS subjects the browser subscribes to. */
export const LIVE = {
  leads: "willy.leads",
  lead: (id: string) => `willy.lead.${id}`,
  leadLog: (id: string) => `willy.lead.${id}.log`,
  queue: "willy.queue",
  pipelines: "willy.pipelines",
  workers: "willy.workers",
  issues: (state: "open" | "resolved") => `willy.issues.${state}`,
  sources: "willy.sources",
  settings: "willy.settings",
  resync: "willy.resync",
  beat: "willy.beat",
} as const;

/** How often the background worker publishes `willy.beat`. */
export const BEAT_EVERY_MS = 10_000;

/** How long a tab goes without a beat before it counts itself not live. */
export const BEAT_MISSING_AFTER_MS = 30_000;

/** `POST /live/token`'s reply: where the browser's WebSocket connects and when its cookie expires, or not live. */
export const LiveTokenSchema = z.discriminatedUnion("live", [
  z.object({ live: z.literal(true), url: z.string(), expiresAt: z.iso.datetime() }),
  z.object({ live: z.literal(false) }),
]);
export type LiveToken = z.infer<typeof LiveTokenSchema>;

/** What a live subject carries: when it was read, the payload (null when it could not be built) and whether the object is gone. */
export const liveEnvelope = <T extends z.ZodType>(data: T) =>
  z.object({ asOf: z.iso.datetime(), data: data.nullable(), deleted: z.literal(true).optional() });

export const LiveLogPayloadSchema = z.object({
  items: z.array(LogItemSchema),
  removed: z.array(z.string()),
  entryCount: z.int(),
});
export type LiveLogPayload = z.infer<typeof LiveLogPayloadSchema>;

export const LiveCardsPayloadSchema = z.object({
  cards: z.array(LeadCardSchema),
  removed: z.array(z.string()),
});
export type LiveCardsPayload = z.infer<typeof LiveCardsPayloadSchema>;

/** The payload schema of each subject kind. */
export const LIVE_SCHEMAS = {
  lead: LeadDetailSchema,
  leadLog: LiveLogPayloadSchema,
  leads: LiveCardsPayloadSchema,
  queue: QueueStagesSchema,
  pipelines: PipelinePageSchema,
  workers: z.array(WorkerSchema),
  issues: IssuePageSchema,
  sources: z.array(SourceViewSchema),
  settings: z.null(),
} as const;
export type LiveKind = keyof typeof LIVE_SCHEMAS;
