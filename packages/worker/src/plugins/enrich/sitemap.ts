import { robotsAllows, robotsSitemaps } from "../../net/robots";
import { type FetchCtx, fetchFollowing, sameSite } from "../../net/web";

export const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;
export const MAX_SITEMAP_URLS = 10_000;
const DEFAULT_PRIORITY = 0.5;
const XML = /^(application|text)\/(xml|[a-z.+-]*\+xml)\b/i;
const SKIPPED_EXTENSIONS =
  /\.(pdf|zip|gz|png|jpe?g|gif|svg|webp|ico|mp4|mov|mp3|css|js|json|xml|txt|csv|docx?|xlsx?|pptx?)$/i;
const MAX_CANDIDATES = 100;
const NEVER_FETCHED = new Set(["linkedin.com", "x.com", "twitter.com"]);

export interface SitemapEntry {
  url: string;
  priority: number;
}

const decode = (s: string) =>
  s
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();

const tag = (block: string, name: string) =>
  new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(block)?.[1];

/** A URL without its fragment, with the scheme and host lowercased and the root slash added; the input when it does not parse. */
export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url;
  }
}

/** True for a host on linkedin.com, x.com or twitter.com, which willy never fetches. */
export function neverFetched(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return [...NEVER_FETCHED].some((site) => host === site || host.endsWith(`.${site}`));
  } catch {
    return true;
  }
}

/** The page URLs of a sitemap or the child sitemaps of a sitemap index, in file order, at most `MAX_SITEMAP_URLS`. */
export function parseSitemap(xml: string): { kind: "index" | "urlset"; entries: SitemapEntry[] } {
  const index = /<sitemapindex[\s>]/i.test(xml);
  const block = index ? /<sitemap[\s>][\s\S]*?<\/sitemap>/gi : /<url[\s>][\s\S]*?<\/url>/gi;
  const entries: SitemapEntry[] = [];
  for (const match of xml.matchAll(block)) {
    const loc = tag(match[0], "loc");
    if (!loc) continue;
    const raw = tag(match[0], "priority")?.trim();
    const priority = raw ? Number(raw) : Number.NaN;
    entries.push({
      url: decode(loc),
      priority: priority >= 0 && priority <= 1 ? priority : DEFAULT_PRIORITY,
    });
    if (entries.length >= MAX_SITEMAP_URLS) break;
  }
  return { kind: index ? "index" : "urlset", entries };
}

/** FNV-1a with a final mix, so the order of equal-priority URLs depends on the URL only. */
function seed(url: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < url.length; i++) hash = Math.imul(hash ^ url.charCodeAt(i), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

/** Descending priority, then a stable shuffle seeded by the URL. */
export const orderEntries = (entries: SitemapEntry[]): SitemapEntry[] =>
  [...entries].sort((a, b) => b.priority - a.priority || seed(a.url) - seed(b.url));

async function readSitemap(url: string, home: string, ctx: FetchCtx) {
  if (!sameSite(home, url)) return undefined;
  const allowed = async (hop: string) =>
    !neverFetched(hop) &&
    (await robotsAllows(hop, new URL(hop).pathname + new URL(hop).search, ctx));
  try {
    const res = await fetchFollowing(url, ctx, {
      beforeHop: allowed,
      accept: XML,
      maxBytes: MAX_SITEMAP_BYTES,
    });
    return res?.ok ? parseSitemap(res.text) : undefined;
  } catch (err) {
    ctx.signal.throwIfAborted();
    ctx.log(`sitemap ${url} unavailable: ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
}

const isGzip = (url: string) => /\.gz$/i.test(new URL(url, "http://x").pathname);

/** Candidate page URLs from the site's sitemap, best first and without repeats: same site, allowed by robots, none in `known` (normalised URLs). */
export async function sitemapCandidates(
  home: string,
  known: Set<string>,
  ctx: FetchCtx,
): Promise<string[]> {
  const listed = await robotsSitemaps(home, ctx);
  const first = listed.find((u) => sameSite(home, u) && !neverFetched(u) && !isGzip(u));
  const start = first ?? new URL("/sitemap.xml", home).href;
  let parsed = await readSitemap(start, home, ctx);
  if (parsed?.kind === "index") {
    const child = parsed.entries.find((e) => !isGzip(e.url));
    parsed = child ? await readSitemap(child.url, home, ctx) : undefined;
  }
  const picked: string[] = [];
  const seen = new Set(known);
  for (const { url } of orderEntries(parsed?.kind === "urlset" ? parsed.entries : [])) {
    if (picked.length >= MAX_CANDIDATES) break;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(parsedUrl.protocol)) continue;
    if (!sameSite(home, url) || neverFetched(url) || seen.has(normalizeUrl(url))) continue;
    if (SKIPPED_EXTENSIONS.test(parsedUrl.pathname)) continue;
    if (!(await robotsAllows(url, parsedUrl.pathname + parsedUrl.search, ctx))) continue;
    const normal = normalizeUrl(url);
    seen.add(normal);
    picked.push(normal);
  }
  return picked;
}
