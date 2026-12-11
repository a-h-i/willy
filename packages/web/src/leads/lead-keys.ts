import type { OlderInclude } from "@willy/shared";

export const LEAD_KEYS = {
  all: ["leads"] as const,
  ready: (q: string, filter: ReadyFilter) => ["leads", "ready", q, filter] as const,
  contacted: (q: string) => ["leads", "contacted", q] as const,
  inTalks: (q: string) => ["leads", "inTalks", q] as const,
  older: (q: string, include: OlderInclude[], cutoff: number) =>
    ["leads", "older", q, include, cutoff] as const,
  summary: (q: string, since: string | null, filter: ReadyFilter) =>
    ["leads", "summary", q, since, filter] as const,
};

/** What narrows Ready: the ids of the pipelines that found the lead (empty means all) and the score a new lead needs to be on it. */
export interface ReadyFilter {
  foundBy: string[];
  cutoff: number;
}
