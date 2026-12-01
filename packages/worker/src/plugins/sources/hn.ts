import type { Candidate, CandidateFacts, SourceConfig } from "@willy/shared";
import { z } from "zod";
import { candidate, domainOf, fetchOk, normaliseUrl, type SourceCtx } from "./common";

const ALGOLIA = "https://hn.algolia.com/api/v1";
const MAX_PAGES = 3;
const PAGE_SIZE = 100;
const WEEK_SECONDS = 7 * 24 * 3600;

const SearchResponse = z.object({
  nbPages: z.number(),
  hits: z.array(
    z.looseObject({
      objectID: z.string(),
      title: z.string().nullish(),
      url: z.string().nullish(),
      created_at: z.string(),
    }),
  ),
});

const HnComment = z.looseObject({
  id: z.union([z.number(), z.string()]).optional(),
  created_at: z.string(),
  text: z.string().nullish(),
});
type HnComment = z.infer<typeof HnComment>;
const HnThread = z.looseObject({ children: z.array(z.unknown()).optional() });

const REGION_WORDS = [
  "usa",
  "us",
  "united states",
  "canada",
  "uk",
  "united kingdom",
  "europe",
  "eu",
  "emea",
  "apac",
  "latam",
  "asia",
  "africa",
  "germany",
  "france",
  "spain",
  "portugal",
  "netherlands",
  "ireland",
  "sweden",
  "norway",
  "denmark",
  "finland",
  "poland",
  "switzerland",
  "austria",
  "italy",
  "india",
  "japan",
  "australia",
  "brazil",
  "israel",
  "london",
  "berlin",
  "paris",
  "amsterdam",
  "new york",
  "nyc",
  "san francisco",
  "sf",
  "bay area",
  "seattle",
  "boston",
  "austin",
  "toronto",
  "worldwide",
  "global",
];

export async function discoverHn(config: SourceConfig<"hn">, ctx: SourceCtx): Promise<Candidate[]> {
  return config.mode === "show_hn" ? showHn(ctx) : whoIsHiring(ctx);
}

/** Title without "Show HN:" and without the tagline after the first separator. */
export function showHnName(title: string): string {
  const stripped = title.replace(/^\s*show hn\s*[:–—-]?\s*/i, "");
  return (stripped.split(/ – | — | - | \| |:/)[0] ?? "").trim().slice(0, 200);
}

async function showHn(ctx: SourceCtx): Promise<Candidate[]> {
  const since = Math.floor(Date.now() / 1000) - WEEK_SECONDS;
  const out: Candidate[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${ALGOLIA}/search_by_date?tags=show_hn&numericFilters=created_at_i%3E${since}&hitsPerPage=${PAGE_SIZE}&page=${page}`;
    const body = SearchResponse.parse(await (await fetchOk(url, ctx)).json());
    for (const hit of body.hits) {
      const name = showHnName(hit.title ?? "");
      if (!hit.url || !name) continue;
      out.push(
        candidate(name, hit.url, `https://news.ycombinator.com/item?id=${hit.objectID}`, {
          postedAt: new Date(hit.created_at).toISOString(),
        }),
      );
    }
    if (page + 1 >= body.nbPages) break;
  }
  return out;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e.startsWith("#")) {
      const code = e.startsWith("#x")
        ? Number.parseInt(e.slice(2), 16)
        : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function firstLine(html: string): string {
  const head = html.split(/<p>|<br\s*\/?>|\n/i)[0] ?? "";
  return decodeEntities(head.replace(/<[^>]*>/g, "")).trim();
}

function firstExternalHref(html: string): string | null {
  for (const m of html.matchAll(/href="([^"]+)"/gi)) {
    const href = decodeEntities(m[1] ?? "");
    const url = href.includes("://") ? normaliseUrl(href) : null;
    const domain = url ? domainOf(url) : null;
    if (url && domain && domain !== "news.ycombinator.com") return url;
  }
  return null;
}

const NOT_REMOTE = /\bno\s+remote\b|\bnot\s+remote\b|\bonsite\s+only\b/i;

function isLocation(part: string): boolean {
  if (NOT_REMOTE.test(part)) return false;
  const lower = part.toLowerCase();
  if (lower.includes("remote")) return true;
  return (
    lower.split(/[\s,/()]+/).some((w) => REGION_WORDS.includes(w)) || REGION_WORDS.includes(lower)
  );
}

function parseHiringComment(comment: HnComment, commentId: string): Candidate | null {
  const html = comment.text;
  if (!html) return null;
  const url = firstExternalHref(html);
  const parts = firstLine(html)
    .split("|")
    .map((p) => p.trim())
    .filter(Boolean);
  const name = parts[0];
  if (!url || !name) return null;
  const facts: CandidateFacts = { postedAt: new Date(comment.created_at).toISOString() };
  const regions = parts.slice(1).filter(isLocation);
  if (regions.length) facts.regions = regions;
  if (parts.some((p) => !NOT_REMOTE.test(p) && /\bremote\b/i.test(p)))
    facts.extra = { remote: "true" };
  return candidate(name, url, `https://news.ycombinator.com/item?id=${commentId}`, facts);
}

async function whoIsHiring(ctx: SourceCtx): Promise<Candidate[]> {
  const search = SearchResponse.parse(
    await (
      await fetchOk(`${ALGOLIA}/search_by_date?tags=story,author_whoishiring&hitsPerPage=10`, ctx)
    ).json(),
  );
  const thread = search.hits.find((h) => h.title?.startsWith("Ask HN: Who is hiring"));
  if (!thread) throw new Error("no 'Ask HN: Who is hiring' thread found");
  const item = HnThread.parse(
    await (await fetchOk(`${ALGOLIA}/items/${thread.objectID}`, ctx)).json(),
  );
  const out: Candidate[] = [];
  for (const child of item.children ?? []) {
    const comment = HnComment.safeParse(child);
    if (!comment.success || comment.data.id === undefined) continue;
    const c = parseHiringComment(comment.data, String(comment.data.id));
    if (c) out.push(c);
  }
  return out;
}
