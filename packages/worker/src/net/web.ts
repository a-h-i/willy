import { siteInfo, siteOf } from "@willy/shared/site";
import { politeFetch } from "./http";
import { isParkingUrl } from "./parking";
import type { RobotsCache } from "./robots";

export interface FetchCtx {
  signal: AbortSignal;
  log: (msg: string) => void;
  fetch?: typeof fetch;
  spacingMs?: number;
  /** The lead's domain: a chain starting there may redirect to other sites. */
  leadSite?: string;
  /** robots.txt results shared across jobs; without it robots.txt is read once per ctx. */
  robots?: RobotsCache;
}

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export const sameSite = (a: string, b: string) => {
  const site = siteOf(a);
  return site !== undefined && site === siteOf(b);
};

export interface Fetched {
  url: string;
  status: number;
  ok: boolean;
  contentType: string;
  text: string;
  /** The final response's headers; absent when parked. */
  headers?: Headers;
  /** The chain reached a parking or domain-sale host, which was not fetched; status 0, no text. */
  parked?: true;
}

/** Reads at most `limit` bytes of a body and cancels the rest; `truncated` says more was available. */
export async function readCapped(
  res: Response,
  limit: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total <= limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const truncated = total > limit;
  const bytes = Buffer.concat(chunks).subarray(0, limit);
  return { text: new TextDecoder().decode(bytes), truncated };
}

/**
 * GETs a URL, following up to five redirects to http(s) URLs: to any site when the URL is on `ctx.leadSite`
 * (unless that sits under a private suffix such as github.io) or `opts.crossSite` is set, else on the URL's own registrable site. Applies `opts.beforeHop` to every URL;
 * null when a hop is refused or leaves the allowed sites, `parked` when a hop reaches a parking host.
 */
export async function fetchFollowing(
  url: string,
  ctx: FetchCtx,
  opts: {
    beforeHop?: (url: string) => Promise<boolean>;
    accept?: RegExp;
    maxBytes?: number;
    crossSite?: boolean;
    /** Deadline per request, passed to `politeFetch`. */
    timeoutMs?: number;
    /** Request headers sent on every hop. */
    headers?: Record<string, string>;
  } = {},
): Promise<Fetched | null> {
  const fromLead =
    ctx.leadSite !== undefined && sameSite(url, ctx.leadSite) && !siteInfo(ctx.leadSite)?.isPrivate;
  const anySite = opts.crossSite || fromLead;
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (opts.beforeHop && !(await opts.beforeHop(current))) return null;
    const res = await politeFetch(current, {
      signal: ctx.signal,
      fetch: ctx.fetch,
      spacingMs: ctx.spacingMs,
      redirect: "manual",
      timeoutMs: opts.timeoutMs,
      headers: opts.headers,
    });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) {
      const contentType = res.headers.get("content-type") ?? "";
      const wanted = !opts.accept || opts.accept.test(contentType);
      if (!wanted) await res.body?.cancel().catch(() => {});
      const text = wanted ? (await readCapped(res, opts.maxBytes ?? MAX_BODY_BYTES)).text : "";
      return {
        url: current,
        status: res.status,
        ok: res.ok,
        contentType,
        text,
        headers: res.headers,
      };
    }
    await res.body?.cancel().catch(() => {});
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return null;
    }
    if (next.protocol !== "http:" && next.protocol !== "https:") return null;
    if (isParkingUrl(next.href)) {
      return { url: next.href, status: 0, ok: false, contentType: "", text: "", parked: true };
    }
    if (!anySite && !sameSite(url, next.href)) return null;
    current = next.href;
  }
  return null;
}
