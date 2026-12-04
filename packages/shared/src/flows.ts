import type { FactsProviderName } from "./signals";

/** The facts tiers in precedence order, best first. */
export const FACTS_TIERS = [
  "search-remote",
  "search-local",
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
] as const;

export type EnrichNode = (typeof ENRICH_NODES)[number];

export type FlowNode = (typeof FACTS_NODES)[number] | (typeof POSTS_NODES)[number] | EnrichNode;

/** The fact kinds a run looks for. */
export const CORE_KINDS = ["team_size", "headquarters", "founded"] as const;

/** Days a run lasts before the next pages completion starts a new one. */
export const RUN_DAYS = 90;

/** Where a stored company page came from: the company's own site or a web search. */
export type PageSource = "site" | "search";

/** What a web search for a company looked for. */
export type SearchPurpose = "company" | "posts";
