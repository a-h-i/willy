import type { Capability, JobType, LlmRequest, SearchTavilyPayload } from "@willy/shared";
import type { GeminiConfig, TavilyConfig } from "../config";
import type { Cooldowns } from "../cooldowns";
import type { LlmProvider } from "../llm/provider";
import { enrichDns } from "../plugins/enrich/dns";
import { enrichGithub } from "../plugins/enrich/github";
import { enrichHttp } from "../plugins/enrich/http";
import { enrichJobs } from "../plugins/enrich/jobs";
import { enrichPages } from "../plugins/enrich/pages";
import { enrichSubdomains } from "../plugins/enrich/subdomains";
import { createTavilyLimiter, tavilySearch } from "../search/tavily";
import { feedFetch } from "../steps/feed-fetch";
import { hnSearch } from "../steps/hn-search";
import { createLlmExtract } from "../steps/llm-extract";
import { wikidataLookup } from "../steps/wikidata";
import { cloudRanges } from "./cloud-ranges";
import { createEmbedTexts } from "./embed-texts";
import { ping } from "./ping";
import { sourceRun } from "./source-run";

// biome-ignore lint/suspicious/noExplicitAny: handlers are stored by job type with differing payloads
export type Handler<P = any, R = unknown> = (
  payload: P,
  ctx: { signal: AbortSignal; log: (msg: string) => void; llm?: LlmRequest },
) => Promise<R>;

export type Handlers = Partial<Record<JobType, Handler>>;

export const handlers: Handlers = {
  ping,
  source_run: sourceRun,
  enrich_dns: enrichDns,
  enrich_http: enrichHttp,
  enrich_subdomains: enrichSubdomains,
  enrich_pages: enrichPages,
  enrich_jobs: enrichJobs,
  enrich_github: enrichGithub,
  feed_fetch: feedFetch,
  cloud_ranges: cloudRanges,
};

/** Handlers of the flow steps, which report quota through the worker's cooldowns; `search_tavily` only with a Tavily token, `llm_extract` only with model providers, `embed_texts` only with the embed option. */
export function withSteps(
  handlers: Handlers,
  deps: {
    cooldowns: Cooldowns;
    tavily?: TavilyConfig | null;
    fetch?: typeof fetch;
    providers?: Record<string, LlmProvider>;
    embed?: { cacheDir: string; signal?: AbortSignal; log?: (msg: string) => void };
  },
): Handlers {
  const steps: Handlers = {
    ...handlers,
    wikidata_lookup: (payload: { domain: string }, ctx) =>
      wikidataLookup(payload.domain, { signal: ctx.signal, cooldowns: deps.cooldowns }),
    hn_search: (payload: { domain: string }, ctx) =>
      hnSearch(payload.domain, { signal: ctx.signal, cooldowns: deps.cooldowns }),
  };
  const tavily = deps.tavily;
  if (tavily) {
    const limiter = createTavilyLimiter(tavily);
    steps.search_tavily = (payload: SearchTavilyPayload, ctx) =>
      tavilySearch(payload, {
        token: tavily.token,
        fetch: deps.fetch ?? fetch,
        signal: ctx.signal,
        limiter,
        cooldowns: deps.cooldowns,
      });
  }
  if (deps.embed) {
    steps.embed_texts = createEmbedTexts({
      ...deps.embed,
      fetch: deps.fetch,
      cooldowns: deps.cooldowns,
    });
  }
  if (deps.providers) steps.llm_extract = createLlmExtract(deps.providers);
  return steps;
}

/** The capabilities the flow steps add to the worker's offer: `search:tavily` with a Tavily token, bare `llm:gemini` with a Gemini token. */
export function stepCapabilities(
  tavily: TavilyConfig | null,
  gemini: GeminiConfig | null = null,
): Capability[] {
  return [...(tavily ? ["search:tavily"] : []), ...(gemini ? ["llm:gemini"] : [])];
}
