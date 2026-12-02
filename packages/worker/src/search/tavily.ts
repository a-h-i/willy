import {
  type Capability,
  type SearchTavilyPayload,
  type SearchTavilyResult,
  truncate,
} from "@willy/shared";
import type { Cooldowns } from "../cooldowns";
import { createLimiter, type Limiter, nextLocalMidnight } from "../net/limits";
import { QuotaExhausted } from "../quota";

const ENDPOINT = "https://api.tavily.com/search";
const QUOTA: Capability = "search:tavily";
const TIMEOUT_MS = 30_000;
const QUOTA_STATUSES = new Set([429, 432, 433]);
const MAX_RESULTS = 10;
const MAX_TITLE = 300;
const MAX_SNIPPET = 1500;
const MAX_TEXT = 20_000;
const MAX_PUBLISHED = 40;
const MAX_ERROR_TEXT = 200;

type SearchResult = SearchTavilyResult["results"][number];

export interface TavilyDeps {
  token: string;
  fetch: typeof fetch;
  signal: AbortSignal;
  limiter: Limiter;
  cooldowns: Cooldowns;
}

interface RawResult {
  url?: unknown;
  title?: unknown;
  content?: unknown;
  raw_content?: unknown;
  score?: unknown;
  published_date?: unknown;
}

/** The worker's Tavily limiter, its day ending at local midnight. */
export function createTavilyLimiter(limits: { rpm: number | null; rpd: number | null }): Limiter {
  return createLimiter({ capability: QUOTA, ...limits, resetAt: nextLocalMidnight });
}

/** Seconds or an HTTP date in a Retry-After header, as the time to retry at. */
function retryAfterOf(header: string | null): Date | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return new Date(Date.now() + seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : new Date(at);
}

const text = (value: unknown, max: number) =>
  typeof value === "string" ? truncate(value.toWellFormed(), max) : "";

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** A result with an http(s) URL, each field cut to the step's limits. */
function mapResult(item: unknown): SearchResult[] {
  if (!item || typeof item !== "object") return [];
  const raw = item as RawResult;
  const url = httpUrl(raw.url);
  if (!url) return [];
  const score = typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : 0;
  const published = text(raw.published_date, MAX_PUBLISHED);
  return [
    {
      url,
      title: text(raw.title, MAX_TITLE),
      snippet: text(raw.content, MAX_SNIPPET),
      text: typeof raw.raw_content === "string" ? text(raw.raw_content, MAX_TEXT) : null,
      score,
      ...(published ? { publishedAt: published } : {}),
    },
  ];
}

/** The provider's error text from a failed response, without the token. */
async function errorText(res: Response, token: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { detail?: { error?: unknown } } | null;
  const error = body?.detail?.error;
  if (typeof error !== "string") return "";
  return `: ${truncate(error.replaceAll(token, "[redacted]").toWellFormed(), MAX_ERROR_TEXT)}`;
}

/** One Tavily search; quota answers become `QuotaExhausted("search:tavily")`. */
export async function tavilySearch(
  req: SearchTavilyPayload,
  deps: TavilyDeps,
): Promise<SearchTavilyResult> {
  if (deps.cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
  await deps.limiter.acquire(deps.signal);
  const res = await deps.fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${deps.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: req.query,
      search_depth: "basic",
      max_results: req.maxResults,
      include_raw_content: "text",
      include_usage: true,
      exclude_domains: req.excludeDomains,
      ...(req.timeRange ? { time_range: req.timeRange } : {}),
    }),
    signal: AbortSignal.any([deps.signal, AbortSignal.timeout(TIMEOUT_MS)]),
  });
  if (res.status === 401) {
    await res.body?.cancel();
    throw new QuotaExhausted(QUOTA, { rejectedKey: true });
  }
  if (QUOTA_STATUSES.has(res.status)) {
    await res.body?.cancel();
    throw new QuotaExhausted(QUOTA, { retryAfter: retryAfterOf(res.headers.get("Retry-After")) });
  }
  if (!res.ok) throw new Error(`tavily answered ${res.status}${await errorText(res, deps.token)}`);
  deps.cooldowns.succeeded(QUOTA);
  const body = (await res.json()) as { results?: unknown; usage?: { credits?: unknown } };
  const raw: unknown[] = Array.isArray(body.results) ? body.results : [];
  const credits = body.usage?.credits;
  return {
    results: raw.flatMap(mapResult).slice(0, MAX_RESULTS),
    credits: typeof credits === "number" && Number.isFinite(credits) ? Math.round(credits) : 0,
  };
}
