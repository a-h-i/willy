import type { Capability, JobType, LlmRequest, WebSearchPayload } from "@willy/shared";
import type { DeepSeekConfig, TavilyConfig } from "../config";
import type { Cooldowns } from "../cooldowns";
import type { LlmProvider } from "../llm/provider";
import type { RobotsCache } from "../net/robots";
import { enrichDns } from "../plugins/enrich/dns";
import { enrichGithub } from "../plugins/enrich/github";
import { enrichHttp } from "../plugins/enrich/http";
import { enrichJobs } from "../plugins/enrich/jobs";
import { enrichPages } from "../plugins/enrich/pages";
import { enrichStatus } from "../plugins/enrich/status";
import { enrichSubdomains } from "../plugins/enrich/subdomains";
import { createDeepSeekSearchLimiter, deepseekSearcher } from "../search/deepseek";
import { createTavilyLimiter, tavilySearcher } from "../search/tavily";
import { WEB_SEARCH, webSearch } from "../search/web";
import { feedFetch } from "../steps/feed-fetch";
import { hnSearch } from "../steps/hn-search";
import { createLlmExtract } from "../steps/llm-extract";
import { wikidataLookup } from "../steps/wikidata";
import { cloudRanges } from "./cloud-ranges";
import { createEmbedTexts } from "./embed-texts";
import { ping } from "./ping";
import { createResearch } from "./research";
import { sourceRun } from "./source-run";
import { createTraits } from "./traits";

// biome-ignore lint/suspicious/noExplicitAny: handlers are stored by job type with differing payloads
export type Handler<P = any, R = unknown> = (
  payload: P,
  ctx: { signal: AbortSignal; log: (msg: string) => void; llm?: LlmRequest; robots?: RobotsCache },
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
  enrich_status: enrichStatus,
  feed_fetch: feedFetch,
  cloud_ranges: cloudRanges,
};

/** Handlers of the flow steps, which report quota through the worker's cooldowns; `web_search` only with a DeepSeek or Tavily token, `llm_extract` and `traits` only with model providers, `research` only with a provider that can research, `embed_texts` only with the embed option. */
export function withSteps(
  handlers: Handlers,
  deps: {
    cooldowns: Cooldowns;
    deepseek?: DeepSeekConfig | null;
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
  const { deepseek, tavily } = deps;
  const searchers = [
    ...(deepseek
      ? [
          deepseekSearcher({
            token: deepseek.token,
            fetch: deps.fetch ?? fetch,
            limiter: createDeepSeekSearchLimiter(deepseek.search),
            cooldowns: deps.cooldowns,
          }),
        ]
      : []),
    ...(tavily
      ? [
          tavilySearcher({
            token: tavily.token,
            fetch: deps.fetch ?? fetch,
            limiter: createTavilyLimiter(tavily),
            cooldowns: deps.cooldowns,
          }),
        ]
      : []),
  ];
  if (searchers.length > 0) {
    steps.web_search = (payload: WebSearchPayload, ctx) =>
      webSearch(payload, { searchers, cooldowns: deps.cooldowns, signal: ctx.signal });
  }
  if (deps.embed) {
    steps.embed_texts = createEmbedTexts({
      ...deps.embed,
      fetch: deps.fetch,
      cooldowns: deps.cooldowns,
    });
  }
  if (deps.providers) {
    steps.llm_extract = createLlmExtract(deps.providers);
    steps.traits = createTraits(deps.providers);
  }
  if (deps.providers && Object.values(deps.providers).some((p) => p.research)) {
    steps.research = createResearch(deps.providers);
  }
  return steps;
}

/** The capabilities the flow steps add to the worker's offer: `search:web` with a DeepSeek or Tavily token, bare `llm:gemini` beside any listed Gemini model. */
export function stepCapabilities(config: {
  deepseek: DeepSeekConfig | null;
  tavily: TavilyConfig | null;
  llm?: Capability[];
}): Capability[] {
  return [
    ...(config.deepseek || config.tavily ? [WEB_SEARCH] : []),
    ...(config.llm?.some((c) => c.startsWith("llm:gemini:")) ? (["llm:gemini"] as const) : []),
  ];
}
