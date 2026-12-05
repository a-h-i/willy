import type { FactsProviderName } from "./signals";

/** The facts tiers in precedence order, best first; `search-remote` is a stored tier nothing queues and ranks after `search-local`. */
export const FACTS_TIERS = [
  "search-local",
  "search-remote",
  "wikidata",
  "site",
  "pages",
] as const satisfies readonly FactsProviderName[];

/** Every node of the facts flow. */
export const FACTS_NODES = [...FACTS_TIERS, "search"] as const;

/** Every node of the posts flow. */
export const POSTS_NODES = ["feeds", "hn", "search_posts"] as const;

/** Every node of the enrich flow, each named after its job type. */
export const ENRICH_NODES = [
  "enrich_dns",
  "enrich_http",
  "enrich_pages",
  "enrich_subdomains",
  "enrich_jobs",
  "enrich_github",
  "enrich_status",
] as const;

export type EnrichNode = (typeof ENRICH_NODES)[number];

/** The research flow's nodes: the brief, then the traits read from it. */
export const RESEARCH_NODES = ["research", "traits"] as const;

export type FlowNode =
  | (typeof FACTS_NODES)[number]
  | (typeof POSTS_NODES)[number]
  | EnrichNode
  | (typeof RESEARCH_NODES)[number];

/** The fact kinds a run looks for. */
export const CORE_KINDS = ["team_size", "headquarters", "founded"] as const;

/** Days a run lasts before the next pages completion starts a new one. */
export const RUN_DAYS = 90;

/** Where a stored company page came from: the company's own site or a web search. */
export type PageSource = "site" | "search";

/** What a web search for a company looked for. */
export type SearchPurpose = "company" | "posts";
