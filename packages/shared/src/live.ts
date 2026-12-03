import { z } from "zod";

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
} as const;

/** `POST /live/token`'s reply: where the browser's WebSocket connects and when its cookie expires, or not live. */
export const LiveTokenSchema = z.discriminatedUnion("live", [
  z.object({ live: z.literal(true), url: z.string(), expiresAt: z.iso.datetime() }),
  z.object({ live: z.literal(false) }),
]);
export type LiveToken = z.infer<typeof LiveTokenSchema>;
