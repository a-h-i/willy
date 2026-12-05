import { z } from "zod";
import { noNul } from "./accounts";
import type { Capability } from "./capabilities";
import { CloudProviderSchema } from "./cloud";
import { CandidateSchema } from "./companies";
import { EMBED_MODEL, embedCapability } from "./embed";
import { ExtractDocumentSchema, OrgDataSchema, PostItemSchema, SiteMetaSchema } from "./findings";
import { FitGateSchema, FitResearchSchema, FitTriggerSchema } from "./fit-snapshot";
import { DossierSchema } from "./fits";
import {
  ExtractModelSchema,
  LlmProviderNameSchema,
  LlmRequestSchema,
  type LlmTask,
  llmTaskRequirement,
} from "./llm";
import { SourceConfigSchemas } from "./plugins";
import {
  BriefSourceSchema,
  MAX_BRIEF_CHARS,
  MAX_BRIEF_SOURCES,
  ResearchUsageSchema,
} from "./research";
import { MAX_RESEARCH_PROMPT } from "./research-prompt";
import { MAX_SEARCH_QUERY } from "./search";
import { LeaderRoleSchema, PageKindSchema, SignalSchema } from "./signals";
import { MAX_TRAITS_PROMPT } from "./traits-prompt";

const SignalsSchema = z.array(SignalSchema).max(500);

const sourceRunPayload = <K extends string, C extends z.ZodType>(kind: K, config: C) =>
  z.object({
    sourceId: z.uuid(),
    kind: z.literal(kind),
    config,
    since: z.iso.datetime().optional(),
  });

/** The web search providers a worker can answer a `web_search` with. */
export const SearchProviderSchema = z.enum(["deepseek", "tavily"]);
export type SearchProvider = z.infer<typeof SearchProviderSchema>;

export const JobStatusSchema = z.enum(["queued", "leased", "done", "failed"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export interface JobDefinition<P, R> {
  type: string;
  payload: z.ZodType<P>;
  result: z.ZodType<R>;
  requires: Capability[];
  maxAttempts: number;
  /** The LLM task whose config the lease resolves and hands the worker. */
  llmTask?: LlmTask;
  /** Queued only with exactly one `llm:` capability in its enqueue requirements. */
  needsOneLlm?: boolean;
  /** The done job keeps no result once its applier ran. */
  discardResult?: boolean;
}

export function defineJob<P, R>(def: {
  type: string;
  payload: z.ZodType<P>;
  result: z.ZodType<R>;
  requires: Capability[];
  maxAttempts?: number;
  llmTask?: LlmTask;
  needsOneLlm?: boolean;
  discardResult?: boolean;
}): JobDefinition<P, R> {
  const task = def.llmTask === undefined ? [] : [llmTaskRequirement(def.llmTask)];
  return {
    ...def,
    requires: [...def.requires, ...task, `job:${def.type}`],
    maxAttempts: def.maxAttempts ?? 5,
  };
}

export const JOBS = {
  ping: defineJob({
    type: "ping",
    payload: z.object({ message: z.string() }),
    result: z.object({ echoed: z.string(), at: z.string() }),
    requires: [],
  }),
  source_run: defineJob({
    type: "source_run",
    payload: z.discriminatedUnion("kind", [
      sourceRunPayload("yc", SourceConfigSchemas.yc),
      sourceRunPayload("hn", SourceConfigSchemas.hn),
      sourceRunPayload("list", SourceConfigSchemas.list),
      sourceRunPayload("ted", SourceConfigSchemas.ted),
      sourceRunPayload("uk_fts", SourceConfigSchemas.uk_fts),
      sourceRunPayload("uk_cf", SourceConfigSchemas.uk_cf),
    ]),
    result: z.object({
      candidates: z.array(CandidateSchema),
      skipped: z
        .object({
          filtered: z.number().int().nonnegative(),
          no_domain: z.number().int().nonnegative(),
          shared_host: z.number().int().nonnegative(),
        })
        .optional(),
      cursor: z.iso.datetime().optional(),
    }),
    requires: ["net"],
  }),
  enrich_dns: defineJob({
    type: "enrich_dns",
    payload: z.object({ domain: z.string() }),
    result: z.object({
      signals: SignalsSchema,
      addresses: z
        .array(z.object({ host: z.string(), ip: z.union([z.ipv4(), z.ipv6()]) }))
        .max(64)
        .default([]),
    }),
    requires: ["tool:dnsx"],
  }),
  enrich_http: defineJob({
    type: "enrich_http",
    payload: z.object({ domain: z.string() }),
    result: z.object({ signals: SignalsSchema, finalUrl: z.string().nullable() }),
    requires: ["tool:httpx"],
  }),
  enrich_pages: defineJob({
    type: "enrich_pages",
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
    requires: ["tool:httpx", "tool:trafilatura"],
  }),
  enrich_subdomains: defineJob({
    type: "enrich_subdomains",
    payload: z.object({ domain: z.string() }),
    result: z.object({ signals: SignalsSchema }),
    requires: ["tool:subfinder", "tool:httpx"],
  }),
  enrich_jobs: defineJob({
    type: "enrich_jobs",
    payload: z.object({ domain: z.string(), name: z.string(), careersLinks: z.array(z.string()) }),
    result: z.object({ signals: SignalsSchema }),
    requires: ["net"],
  }),
  enrich_github: defineJob({
    type: "enrich_github",
    payload: z.object({ domain: z.string(), name: z.string(), githubLinks: z.array(z.string()) }),
    result: z.object({ signals: SignalsSchema }),
    requires: ["net", "cred:github"],
  }),
  enrich_status: defineJob({
    type: "enrich_status",
    payload: z.object({
      domain: z.string(),
      name: z.string(),
      statusLinks: z.array(z.string()).max(5),
    }),
    result: z.object({ signals: SignalsSchema }),
    requires: ["net"],
  }),
  qualify_fit: defineJob({
    type: "qualify_fit",
    payload: z.object({
      companyId: z.uuid(),
      serviceId: z.uuid(),
      service: z.object({
        name: z.string(),
        pitch: z.string(),
        targetSignals: z.array(z.string()),
        disqualifiers: z.array(z.string()),
      }),
      dossier: DossierSchema,
      /** The company's merge count when the dossier was built. */
      mergeSeq: z.number().int().optional(),
      gate: FitGateSchema.optional(),
      trigger: FitTriggerSchema.optional(),
      /** The company's research when the dossier was built. */
      research: FitResearchSchema.optional(),
    }),
    /** The model's answer as it came back, unchecked. */
    result: z.object({ output: z.unknown() }),
    requires: [],
    llmTask: "qualify",
    maxAttempts: 3,
  }),
  wikidata_lookup: defineJob({
    type: "wikidata_lookup",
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
    requires: ["net"],
    maxAttempts: 3,
  }),
  web_search: defineJob({
    type: "web_search",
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
    requires: ["net", "search:web"],
    maxAttempts: 3,
  }),
  llm_extract: defineJob({
    type: "llm_extract",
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
    requires: [],
    maxAttempts: 3,
    needsOneLlm: true,
  }),
  research: defineJob({
    type: "research",
    payload: z.object({
      model: z.object({ provider: LlmProviderNameSchema, model: z.string() }),
      prompt: z.object({
        version: z.string().max(50),
        system: z.string().max(MAX_RESEARCH_PROMPT),
        user: z.string().max(MAX_RESEARCH_PROMPT),
      }),
      promptHash: z.string(),
      serviceSlugs: z.array(z.string()),
      /** Whether the queued research holds the company's fits until it ends. */
      holdsFits: z.boolean(),
    }),
    result: z.object({
      text: z.string().max(MAX_BRIEF_CHARS),
      sources: z.array(BriefSourceSchema).max(MAX_BRIEF_SOURCES),
      usage: ResearchUsageSchema,
      seconds: z.number().nonnegative(),
    }),
    requires: [],
    maxAttempts: 2,
  }),
  traits: defineJob({
    type: "traits",
    payload: z.object({
      /** The research row whose brief the traits are read from. */
      researchId: z.uuid(),
      model: ExtractModelSchema,
      prompt: z.object({
        version: z.string().max(50),
        system: z.string().max(20000),
        user: z.string().max(MAX_TRAITS_PROMPT),
      }),
      schema: z.record(z.string(), z.unknown()),
    }),
    result: z.object({ output: z.unknown() }),
    requires: [],
    maxAttempts: 1,
    needsOneLlm: true,
  }),
  feed_fetch: defineJob({
    type: "feed_fetch",
    payload: z.object({
      urls: z.array(z.url()).min(1).max(7),
      maxFeeds: z.literal(3),
      maxItems: z.literal(10),
      domain: z.string().optional(),
    }),
    result: z.object({ items: z.array(PostItemSchema).max(30) }),
    requires: ["net"],
    maxAttempts: 3,
  }),
  embed_texts: defineJob({
    type: "embed_texts",
    payload: z.object({
      model: z.string(),
      texts: z.array(z.string().min(1).max(400)).min(1).max(128),
    }),
    result: z.object({ vectors: z.array(z.array(z.number()).length(256).nullable()).max(128) }),
    requires: [embedCapability(EMBED_MODEL)],
    maxAttempts: 3,
    discardResult: true,
  }),
  hn_search: defineJob({
    type: "hn_search",
    payload: z.object({ domain: z.string(), max: z.literal(10) }),
    result: z.object({ stories: z.array(PostItemSchema).max(10) }),
    requires: ["net"],
    maxAttempts: 3,
  }),
  cloud_ranges: defineJob({
    type: "cloud_ranges",
    payload: z.object({ provider: CloudProviderSchema }),
    result: z.object({
      provider: CloudProviderSchema,
      /** AWS and GCP `syncToken`, Azure `changeNumber`: a number that only grows. */
      version: z.string().regex(/^\d{1,30}$/),
      ranges: z
        .array(
          z.object({
            prefix: z.string().max(50),
            region: z.string().min(1).max(100),
            service: z.string().min(1).max(100),
          }),
        )
        .max(100_000),
    }),
    requires: ["net"],
    discardResult: true,
  }),
};

export type SourceRunPayload = z.infer<typeof JOBS.source_run.payload>;
export type SourceRunOutput = z.infer<typeof JOBS.source_run.result>;
export type WikidataLookupResult = z.infer<typeof JOBS.wikidata_lookup.result>;
export type WebSearchPayload = z.infer<typeof JOBS.web_search.payload>;
export type WebSearchResult = z.infer<typeof JOBS.web_search.result>;
export type FeedFetchPayload = z.infer<typeof JOBS.feed_fetch.payload>;
export type FeedFetchResult = z.infer<typeof JOBS.feed_fetch.result>;
export type HnSearchPayload = z.infer<typeof JOBS.hn_search.payload>;
export type HnSearchResult = z.infer<typeof JOBS.hn_search.result>;
export type CloudRangesPayload = z.infer<typeof JOBS.cloud_ranges.payload>;
export type CloudRangesResult = z.infer<typeof JOBS.cloud_ranges.result>;
export type EmbedTextsPayload = z.infer<typeof JOBS.embed_texts.payload>;
export type EmbedTextsResult = z.infer<typeof JOBS.embed_texts.result>;
export type LlmExtractPayload = z.infer<typeof JOBS.llm_extract.payload>;
export type LlmExtractResult = z.infer<typeof JOBS.llm_extract.result>;
export type ResearchPayload = z.infer<typeof JOBS.research.payload>;
export type ResearchResult = z.infer<typeof JOBS.research.result>;
export type TraitsPayload = z.infer<typeof JOBS.traits.payload>;
export type TraitsResult = z.infer<typeof JOBS.traits.result>;

export type QualifyFitPayload = z.infer<typeof JOBS.qualify_fit.payload>;
export type QualifyFitResult = z.infer<typeof JOBS.qualify_fit.result>;

export type JobType = keyof typeof JOBS;

export function jobDefinition(type: string): JobDefinition<unknown, unknown> | undefined {
  return Object.hasOwn(JOBS, type)
    ? (JOBS[type as JobType] as JobDefinition<unknown, unknown>)
    : undefined;
}

export const ClaimedJobSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  payload: z.unknown(),
  leaseToken: z.uuid(),
  leaseExpiresAt: z.iso.datetime(),
  leaseSeconds: z.number().int().positive(),
  attempt: z.number().int(),
  llm: LlmRequestSchema.optional(),
});
export type ClaimedJob = z.infer<typeof ClaimedJobSchema>;

export const ResultRequestSchema = z.object({ leaseToken: z.uuid(), result: z.unknown() });
export type ResultRequest = z.infer<typeof ResultRequestSchema>;

/** An attempt's failure; `retryAt` asks for the retry no sooner than then, and `final` ends the job with no retry. */
export const FailRequestSchema = z.object({
  leaseToken: z.uuid(),
  error: z.string().max(2000),
  retryAt: z.iso.datetime().optional(),
  final: z.boolean().optional(),
});
export type FailRequest = z.infer<typeof FailRequestSchema>;

export const ReleaseRequestSchema = z.object({
  leaseToken: z.uuid(),
  reason: z.string().trim().min(1).max(200).check(noNul),
});
export type ReleaseRequest = z.infer<typeof ReleaseRequestSchema>;
