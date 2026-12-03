import type { Candidate, CandidateFacts } from "@willy/shared";
import { type PoliteFetchOptions, politeFetch } from "../../net/http";

export interface SourceCtx {
  signal: AbortSignal;
  log: (msg: string) => void;
  fetch?: typeof fetch;
  spacingMs?: number;
}

/** Fetches a URL politely and throws on a non-2xx response, except for the statuses in `accept`, which are returned. */
export async function fetchOk(
  url: string,
  ctx: SourceCtx,
  {
    accept = [],
    ...opts
  }: Pick<PoliteFetchOptions, "timeoutMs" | "method" | "body" | "headers"> & {
    accept?: number[];
  } = {},
): Promise<Response> {
  const res = await politeFetch(url, {
    ...opts,
    signal: ctx.signal,
    fetch: ctx.fetch,
    spacingMs: ctx.spacingMs,
  });
  if (!res.ok && !accept.includes(res.status))
    throw new Error(`${opts.method ?? "GET"} ${url} failed with HTTP ${res.status}`);
  return res;
}

/** Lower-cased host without a leading "www.", or null when the text is not a host or URL. */
export function domainOf(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname;
    const domain = host.toLowerCase().replace(/^www\./, "");
    return domain.includes(".") ? domain : null;
  } catch {
    return null;
  }
}

export function candidate(
  name: string,
  url: string | null,
  sourceUrl: string,
  facts: CandidateFacts,
): Candidate {
  return {
    name: name.slice(0, 200),
    url,
    domain: url ? domainOf(url) : null,
    sourceUrl,
    facts,
    tenders: [],
  };
}

/** The URL when it is http(s), or an https URL for a bare host; null for any other scheme or an invalid value. */
export function normaliseUrl(value: string): string | null {
  const text = value.trim();
  if (text.includes("://")) {
    try {
      const { protocol } = new URL(text);
      return protocol === "http:" || protocol === "https:" ? text : null;
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return null;
  const domain = domainOf(text);
  return domain ? `https://${domain}` : null;
}
