import {
  CandidateSchema,
  ExtractDocumentSchema,
  ExtractModelSchema,
  LeaderRoleSchema,
  LlmProviderNameSchema,
  MAX_SEARCH_QUERY,
  OrgDataSchema,
  PageKindSchema,
  PostItemSchema,
  SignalSchema,
  SiteMetaSchema,
} from "@willy/shared";
import { z } from "zod";

const SignalsSchema = z.array(SignalSchema).max(500);

/** The web search providers a worker can answer a `web_search` with. */
export const SearchProviderSchema = z.enum(["deepseek", "tavily"]);
export type SearchProvider = z.infer<typeof SearchProviderSchema>;

/** What a source plugin returns from one run. */
export const SourceRunOutputSchema = z.object({
  candidates: z.array(CandidateSchema),
  skipped: z
    .object({
      filtered: z.number().int().nonnegative(),
      no_domain: z.number().int().nonnegative(),
      shared_host: z.number().int().nonnegative(),
    })
    .optional(),
  cursor: z.iso.datetime().optional(),
});
export type SourceRunOutput = z.infer<typeof SourceRunOutputSchema>;

/** The payload and result of each step handler. */
export const STEPS = {
  enrich_dns: {
    payload: z.object({ domain: z.string() }),
    result: z.object({
      signals: SignalsSchema,
      addresses: z
        .array(z.object({ host: z.string(), ip: z.union([z.ipv4(), z.ipv6()]) }))
        .max(64)
        .default([]),
    }),
  },
  enrich_http: {
    payload: z.object({ domain: z.string() }),
    result: z.object({ signals: SignalsSchema, finalUrl: z.string().nullable() }),
  },
  enrich_pages: {
    payload: z.object({ domain: z.string(), baseUrl: z.string() }),
    result: z.object({
      signals: SignalsSchema,
      pages: z
        .array(z.object({ url: z.string(), kind: PageKindSchema, text: z.string().max(50_000) }))
        .max(20),
      links: z.object({
        careers: z.array(z.string()),
        github: z.array(z.string()),
        status: z.array(z.string()).max(5).default([]),
      }),
      orgData: z.array(OrgDataSchema).max(10).default([]),
      feeds: z.array(z.string()).max(10).default([]),
      siteMeta: SiteMetaSchema.default({ keywords: [] }),
    }),
  },
  enrich_subdomains: {
    payload: z.object({ domain: z.string() }),
    result: z.object({ signals: SignalsSchema }),
  },
  enrich_jobs: {
    payload: z.object({ domain: z.string(), name: z.string(), careersLinks: z.array(z.string()) }),
    result: z.object({ signals: SignalsSchema }),
  },
  enrich_github: {
    payload: z.object({ domain: z.string(), name: z.string(), githubLinks: z.array(z.string()) }),
    result: z.object({ signals: SignalsSchema }),
  },
  enrich_status: {
    payload: z.object({
      domain: z.string(),
      name: z.string(),
      statusLinks: z.array(z.string()).max(5),
    }),
    result: z.object({ signals: SignalsSchema }),
  },
  wikidata_lookup: {
    payload: z.object({ domain: z.string() }),
    result: z.object({
      item: z
        .object({
          id: z.string().regex(/^Q\d+$/),
          employees: z.number().int().nonnegative().optional(),
          employeesAsOf: z.iso.date().optional(),
          inception: z.string().max(40).optional(),
          hqCountry: z
            .string()
            .regex(/^[A-Z]{2}$/)
            .optional(),
          leaders: z.array(z.object({ name: z.string().max(120), role: LeaderRoleSchema })).max(5),
          industries: z.array(z.string().max(80)).max(10).optional(),
        })
        .nullable(),
    }),
  },
  web_search: {
    payload: z.object({
      query: z.string().min(1).max(MAX_SEARCH_QUERY),
      maxResults: z.number().int().min(1).max(10),
      excludeDomains: z.array(z.string()).max(150),
      timeRange: z.literal("year").optional(),
    }),
    result: z.object({
      results: z
        .array(
          z.object({
            url: z.url({ protocol: /^https?$/ }),
            title: z.string().max(300),
            snippet: z.string().max(1500),
            text: z.string().max(20000).nullable(),
            score: z.number(),
            publishedAt: z.string().optional(),
          }),
        )
        .max(10),
      credits: z.number().int(),
      provider: SearchProviderSchema.default("tavily"),
    }),
  },
  llm_extract: {
    payload: z.object({
      model: ExtractModelSchema,
      prompt: z.object({
        version: z.string().max(50),
        system: z.string().max(20000),
        user: z.string().max(4000),
      }),
      documents: z.array(ExtractDocumentSchema).max(10),
      schema: z.record(z.string(), z.unknown()),
    }),
    result: z.object({
      output: z.unknown(),
      provider: LlmProviderNameSchema,
      model: z.string(),
    }),
  },
  feed_fetch: {
    payload: z.object({
      urls: z.array(z.url()).min(1).max(7),
      maxFeeds: z.literal(3),
      maxItems: z.literal(10),
      domain: z.string().optional(),
    }),
    result: z.object({ items: z.array(PostItemSchema).max(30) }),
  },
  hn_search: {
    payload: z.object({ domain: z.string(), max: z.literal(10) }),
    result: z.object({ stories: z.array(PostItemSchema).max(10) }),
  },
};

export type WikidataLookupResult = z.infer<typeof STEPS.wikidata_lookup.result>;
export type WebSearchPayload = z.infer<typeof STEPS.web_search.payload>;
export type WebSearchResult = z.infer<typeof STEPS.web_search.result>;
export type FeedFetchPayload = z.infer<typeof STEPS.feed_fetch.payload>;
export type FeedFetchResult = z.infer<typeof STEPS.feed_fetch.result>;
export type HnSearchResult = z.infer<typeof STEPS.hn_search.result>;
export type LlmExtractPayload = z.infer<typeof STEPS.llm_extract.payload>;
export type LlmExtractResult = z.infer<typeof STEPS.llm_extract.result>;
