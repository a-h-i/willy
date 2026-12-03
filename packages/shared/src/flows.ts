import type { FactsProviderName } from "./signals";

/** The facts tiers in precedence order, best first. */
export const FACTS_TIERS = [
  "search-gemini",
  "search-local",
  "wikidata",
  "site",
  "pages",
] as const satisfies readonly FactsProviderName[];

/** Every node of the facts flow. */
export const FACTS_NODES = [...FACTS_TIERS, "search"] as const;

/** Every node of the posts flow. */
export const POSTS_NODES = ["feeds", "hn", "search_posts"] as const;

export type FlowNode = (typeof FACTS_NODES)[number] | (typeof POSTS_NODES)[number];

/** The fact kinds a run looks for. */
export const CORE_KINDS = ["team_size", "headquarters", "founded"] as const;
export type CoreKind = (typeof CORE_KINDS)[number];

/** Days a run lasts before the next pages completion starts a new one. */
export const RUN_DAYS = 90;

/** Where a stored company page came from: the company's own site or a web search. */
export type PageSource = "site" | "search";

/** What a web search for a company looked for. */
export type SearchPurpose = "company" | "posts";
