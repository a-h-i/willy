import type { Cooldowns } from "@willy/harness";
import { QuotaExhausted } from "@willy/harness";
import type { PostItem } from "@willy/shared";
import { truncate } from "@willy/shared";
import { politeFetch } from "../net/http";
import { stripHtml } from "../plugins/html";
import type { HnSearchResult } from "../plugins/step-schemas";
import { retryAfterOf } from "./wikidata";

const ALGOLIA = "https://hn.algolia.com/api/v1/search_by_date";
const QUOTA = "job:hn_search";
const TIMEOUT_MS = 30_000;
const MAX_STORIES = 10;
const HITS_PER_PAGE = 20;
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

interface Hit {
  title?: string | null;
  url?: string | null;
  author?: string | null;
  story_text?: string | null;
  created_at?: string | null;
}

/** The story as a post item, or null when its link is missing, not http(s) or not on the domain. */
function postOf(hit: Hit, domain: string): PostItem | null {
  let link: URL;
  try {
    link = new URL(hit.url ?? "");
  } catch {
    return null;
  }
  const host = link.hostname.toLowerCase();
  if (link.protocol !== "http:" && link.protocol !== "https:") return null;
  if (host !== domain && !host.endsWith(`.${domain}`)) return null;
  const published = Date.parse(hit.created_at ?? "");
  const author = truncate(hit.author ?? "", 120);
  return {
    url: link.href,
    title: truncate(hit.title ?? "", 300),
    ...(author ? { author } : {}),
    text: truncate(stripHtml(truncate(hit.story_text ?? "", 4 * 500)), 500),
    ...(Number.isNaN(published) ? {} : { publishedAt: new Date(published).toISOString() }),
    platform: "hn",
    companyFeed: false,
  };
}

/** One Algolia request for stories linking to the domain; a 429 starts the `job:hn_search` cooldown. */
export async function hnSearch(
  domain: string,
  deps: { signal: AbortSignal; cooldowns: Cooldowns; fetch?: typeof fetch; spacingMs?: number },
): Promise<HnSearchResult> {
  const host = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
  if (!HOSTNAME.test(host)) throw new Error(`not a domain: ${domain.slice(0, 100)}`);
  const url = new URL(ALGOLIA);
  url.searchParams.set("query", `"${host}"`);
  url.searchParams.set("restrictSearchableAttributes", "url");
  url.searchParams.set("tags", "story");
  url.searchParams.set("hitsPerPage", String(HITS_PER_PAGE));
  const res = await politeFetch(url.toString(), {
    signal: deps.signal,
    fetch: deps.fetch,
    spacingMs: deps.spacingMs,
    timeoutMs: TIMEOUT_MS,
    redirect: "error",
  });
  if (res.status === 429) {
    await res.body?.cancel();
    throw new QuotaExhausted(QUOTA, { retryAfter: retryAfterOf(res.headers.get("Retry-After")) });
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`hacker news search answered ${res.status}`);
  }
  deps.cooldowns.succeeded(QUOTA);
  const body = (await res.json()) as { hits?: Hit[] };
  const stories = (body.hits ?? [])
    .map((hit) => postOf(hit, host))
    .filter((story): story is PostItem => story !== null)
    .slice(0, MAX_STORIES);
  return { stories };
}
