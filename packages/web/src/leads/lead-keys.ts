import type { OlderInclude } from "@willy/shared";

export const LEAD_KEYS = {
  all: ["leads"] as const,
  ready: (q: string, filter: ReadyFilter) => ["leads", "ready", q, filter] as const,
  contacted: (q: string) => ["leads", "contacted", q] as const,
  inTalks: (q: string) => ["leads", "inTalks", q] as const,
  older: (q: string, include: OlderInclude[]) => ["leads", "older", q, include] as const,
  summary: (q: string, since: string | null, filter: ReadyFilter) =>
    ["leads", "summary", q, since, filter] as const,
};

/** The service slugs and source ids that narrow Ready; empty means all. */
export interface ReadyFilter {
  services: string[];
  sources: string[];
}
