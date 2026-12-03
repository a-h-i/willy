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
