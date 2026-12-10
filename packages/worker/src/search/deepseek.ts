import { type Capability, truncate } from "@willy/shared";
import type { Cooldowns } from "../cooldowns";
import { createLimiter, type Limiter, nextMidnightUtc } from "../net/limits";
import type { WebSearchPayload } from "../plugins/step-schemas";
import { QuotaExhausted } from "../quota";
import { httpUrl, redacted, retryAfterOf, scoreOf, text } from "./fields";
import { type Searcher, SearchFault, type SearchOutcome } from "./web";

const ENDPOINT = "https://api.deepseek.com/v1/tools/search";
const QUOTA: Capability = "search:deepseek";
const TIMEOUT_MS = 30_000;
const MAX_QUERY = 128;
const COUNT = 20;
const MAX_TITLE = 300;
const MAX_SNIPPET = 1500;
const MAX_TEXT = 20_000;
const MAX_PUBLISHED = 40;

type SearchResult = SearchOutcome["results"][number];

export interface DeepSeekDeps {
  token: string;
  fetch: typeof fetch;
  signal: AbortSignal;
  limiter: Limiter;
  cooldowns: Cooldowns;
  now?: () => Date;
}

interface RawResult {
  url?: unknown;
  title?: unknown;
  snippet?: unknown;
  summary?: unknown;
  content?: unknown;
  rerank_score?: unknown;
  date?: unknown;
}

/** The worker's DeepSeek search limiter, its day ending at midnight UTC. */
export function createDeepSeekSearchLimiter(limits: {
  rpm: number | null;
  rpd: number | null;
}): Limiter {
  return createLimiter({ capability: QUOTA, ...limits, resetAt: nextMidnightUtc });
}

/** The query with the past-year operator when asked, cut so both fit DeepSeek's limit. */
function queryOf(req: WebSearchPayload, now: Date): string {
  if (req.timeRange !== "year") return truncate(req.query, MAX_QUERY);
  const yearAgo = new Date(now);
  yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
  const op = ` after:${yearAgo.toISOString().slice(0, 10)}`;
  return truncate(req.query, MAX_QUERY - op.length) + op;
}

/** A result with an http(s) URL, each field cut to the step's limits. */
function mapResult(item: unknown): SearchResult[] {
  if (!item || typeof item !== "object") return [];
  const raw = item as RawResult;
  const url = httpUrl(raw.url);
  if (!url) return [];
  const published = text(raw.date, MAX_PUBLISHED);
  return [
    {
      url,
      title: text(raw.title, MAX_TITLE),
      snippet: text(raw.summary, MAX_SNIPPET) || text(raw.snippet, MAX_SNIPPET),
      text: typeof raw.content === "string" ? text(raw.content, MAX_TEXT) : null,
      score: scoreOf(raw.rerank_score),
      ...(published ? { publishedAt: published } : {}),
    },
  ];
}

const onExcluded = (url: string, excluded: string[]): boolean => {
  const host = new URL(url).hostname;
  return excluded.some((d) => host === d || host.endsWith(`.${d}`));
};

/** The provider's error message from a failed response, `error.message` when a string. */
async function errorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: unknown } } | null;
  const message = body?.error?.message;
  return typeof message === "string" ? message : "";
}

/** The search request; a timeout or network error becomes a `SearchFault`, a worker stop passes through. */
async function post(req: WebSearchPayload, deps: DeepSeekDeps): Promise<Response> {
  try {
    return await deps.fetch(ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${deps.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: queryOf(req, (deps.now ?? (() => new Date()))()),
        count: COUNT,
        need_content: true,
      }),
      signal: AbortSignal.any([deps.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
  } catch (err) {
    if (deps.signal.aborted) throw err;
    const kind = err instanceof Error ? err.name : "error";
    throw new SearchFault(`deepseek search failed: ${kind}`, { cause: err });
  }
}

/** One DeepSeek search; quota answers become `QuotaExhausted("search:deepseek")`. */
export async function deepseekSearch(
  req: WebSearchPayload,
  deps: DeepSeekDeps,
): Promise<SearchOutcome> {
  if (deps.cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
  await deps.limiter.acquire(deps.signal);
  const res = await post(req, deps);
  if (res.status === 401) {
    await res.body?.cancel();
    throw new QuotaExhausted(QUOTA, { rejectedKey: true });
  }
  if (res.status === 402) {
    const message = redacted(await errorMessage(res), deps.token);
    throw new QuotaExhausted(QUOTA, { reason: message || "insufficient balance" });
  }
  if (res.status === 429) {
    await res.body?.cancel();
    throw new QuotaExhausted(QUOTA, { retryAfter: retryAfterOf(res.headers.get("Retry-After")) });
  }
  if (!res.ok) {
    const message = redacted(await errorMessage(res), deps.token);
    throw new SearchFault(`deepseek search answered ${res.status}${message ? `: ${message}` : ""}`);
  }
  deps.cooldowns.succeeded(QUOTA);
  const body = (await res.json()) as { results?: unknown };
  const raw: unknown[] = Array.isArray(body.results) ? body.results : [];
  const results = raw
    .flatMap(mapResult)
    .filter((r) => !onExcluded(r.url, req.excludeDomains))
    .slice(0, req.maxResults);
  return { results, credits: raw.length > 0 ? 1 : 0 };
}

/** DeepSeek as a searcher of the web search chain. */
export function deepseekSearcher(deps: Omit<DeepSeekDeps, "signal">): Searcher {
  return {
    provider: "deepseek",
    capability: QUOTA,
    search: (req, signal) => deepseekSearch(req, { ...deps, signal }),
  };
}
