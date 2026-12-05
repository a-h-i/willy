import {
  type LeaderRole,
  POSTS_NODES,
  type PostItem,
  PostsNodeDataSchema,
  type Signal,
  SiteResultSchema,
  signalKey,
  webSearchQuery,
} from "@willy/shared";
import { and, eq } from "drizzle-orm";
import { companies, signals } from "../db/schema";
import type { ApplyContext } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { getLeadSettings } from "../settings/repo";
import { offeredWithinDay, WEB_SEARCH } from "../workers/offered";
import { enqueueStep } from "./enqueue";
import { canonical, countMerge, updateProvenance } from "./merge";
import { loadResults } from "./results";
import { roleOf } from "./roles";
import { writeSignals } from "./signals";

type PostSignal = Extract<Signal, { type: "post" }>;

const MAX_FEEDS = 3;
const MAX_URL = 2000;
const GUESSED_PATHS = ["/feed", "/rss.xml", "/atom.xml", "/blog/feed"];
const REFUSED_SITES = ["linkedin.com", "x.com", "twitter.com"];
const MAX_POSTS = 20;
const MAX_ITEMS = 30;
const MAX_LEADERS = 5;
const WINDOW_MONTHS = 12;
const DAY_MS = 86_400_000;
const fold = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** True when the folded name stands in the folded text as a whole word. */
function namedIn(haystack: string, name: string): boolean {
  if (name === "") return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(haystack);
}

/** A search item with its author set to the first leader its title or text names, or undefined when it names none. */
function byLeader(item: PostItem, leaders: { name: string }[]): PostItem | undefined {
  const haystack = fold(`${item.title} ${item.text}`);
  const leader = leaders.find((l) => namedIn(haystack, fold(l.name)));
  return leader ? { ...item, author: leader.name } : undefined;
}

/** True for an http(s) URL willy may fetch: not on linkedin.com, x.com or twitter.com, and not over-long. */
function fetchable(href: string): boolean {
  if (href.length > MAX_URL) return false;
  try {
    const url = new URL(href);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !REFUSED_SITES.some((site) => host === site || host.endsWith(`.${site}`))
    );
  } catch {
    return false;
  }
}

/** The feeds step's URLs: the first 3 of the site's feed links willy may fetch, else the four guessed paths on `https://<domain>`. */
export function feedUrls(feeds: readonly string[], domain: string): string[] {
  const found = feeds.filter(fetchable).slice(0, MAX_FEEDS);
  return found.length > 0 ? found : GUESSED_PATHS.map((path) => `https://${domain}${path}`);
}

/** The web search for a company's founders' posts: its name, then who and where to look. */
export function postsQuery(name: string): string {
  return webSearchQuery(name, 'founder OR CEO OR "co-founder" blog OR interview OR podcast');
}

/** Queues the posts steps a new run asks at `priority`: the feeds step over the feed links of the `site` result, the Hacker News search, and the web search when `postSearch` is on and a worker offered web search within the last day. */
export async function queuePostsSteps(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  now: Date,
  priority = 0,
): Promise<void> {
  const [site] = await loadResults(tx, company.id, ["site"]);
  const feeds = site ? SiteResultSchema.parse(site.data).feeds : [];
  const payload = {
    urls: feedUrls(feeds, company.domain),
    maxFeeds: 3,
    maxItems: 10,
    domain: company.domain,
  };
  await enqueueStep(tx, company, "feeds", "feed_fetch", payload, now, { priority });
  await enqueueStep(tx, company, "hn", "hn_search", { domain: company.domain, max: 10 }, now, {
    priority,
  });
  if (!(await getLeadSettings(tx)).postSearch) return;
  if (!(await offeredWithinDay(tx, WEB_SEARCH, now))) return;
  await enqueueStep(
    tx,
    company,
    "search_posts",
    "web_search",
    {
      query: postsQuery(company.name),
      maxResults: 5,
      timeRange: "year",
      excludeDomains: [company.domain],
    },
    now,
    { priority },
  );
}

interface Landed {
  item: PostItem;
  jobId: string | null;
  landedAt: Date;
}

/** The item with a publication date after its landing dated at its landing, so every merge of one landing agrees. */
function notAfter(item: PostItem, landedAt: Date): PostItem {
  return item.publishedAt && Date.parse(item.publishedAt) > landedAt.getTime()
    ? { ...item, publishedAt: landedAt.toISOString() }
    : item;
}

const time = ({ item }: Landed) =>
  item.publishedAt ? Date.parse(item.publishedAt) : Number.NEGATIVE_INFINITY;

/** The items to keep: dated within the last 12 months and the retention period, or undated and landed within it; newest first with undated last, one per URL, at most 20. */
function pickItems(landed: Landed[], now: Date, retentionDays: number): Landed[] {
  const months = new Date(now);
  months.setUTCMonth(months.getUTCMonth() - WINDOW_MONTHS);
  const kept = now.getTime() - retentionDays * DAY_MS;
  const cutoff = Math.max(months.getTime(), kept);
  const recent = landed
    .filter((l) =>
      l.item.publishedAt ? Date.parse(l.item.publishedAt) >= cutoff : l.landedAt.getTime() >= kept,
    )
    .sort((a, b) => (time(a) === time(b) ? 0 : time(b) > time(a) ? 1 : -1));
  const byUrl = new Map<string, Landed>();
  for (const l of recent) {
    const url = l.item.url.trim();
    if (!byUrl.has(url)) byUrl.set(url, l);
    if (byUrl.size === MAX_POSTS) break;
  }
  return [...byUrl.values()];
}

function toSignal(
  { item, landedAt }: Landed,
  leaders: { name: string; role: LeaderRole }[],
): PostSignal {
  const role = roleOf(item.author, leaders, item.companyFeed);
  return {
    type: "post",
    step: "posts",
    url: item.url,
    observedAt: item.publishedAt ?? landedAt.toISOString(),
    strength: role === "founder" || role === "ceo" ? "medium" : "weak",
    ...(item.text ? { evidence: item.text } : {}),
    value: {
      platform: item.platform,
      title: item.title,
      ...(item.author ? { author: item.author } : {}),
      role,
      ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
    },
  };
}

/** Re-merges the company's `post` signals from its stored posts nodes and leader signals, under the pass's company lock: a changed key or value replaces them, moves `last_enriched_at` and counts a merge; a changed source updates them in place; never stamps. */
export async function mergePosts(
  tx: Tx,
  company: { id: string; domain: string },
  now: Date,
  ctx: ApplyContext,
): Promise<"changed" | "provenance" | "same"> {
  const rows = await loadResults(tx, company.id, POSTS_NODES);
  if (rows.length === 0) return "same";
  const leaders = await leadersOf(tx, company.id);
  const landed = rows.flatMap((r) => {
    const parsed = PostsNodeDataSchema.safeParse(r.data);
    const items = parsed.success ? parsed.data.items.slice(0, MAX_ITEMS) : [];
    return items.flatMap((stored) => {
      const item = stored.platform === "search" ? byLeader(stored, leaders) : stored;
      return item
        ? [{ item: notAfter(item, r.landedAt), jobId: r.jobId, landedAt: r.landedAt }]
        : [];
    });
  });
  const stored = await tx
    .select()
    .from(signals)
    .where(and(eq(signals.companyId, company.id), eq(signals.step, "posts")));
  const merged: PostSignal[] = [];
  const jobIds = new Map<string, string | null>();
  const { postRetentionDays } = await getLeadSettings(tx);
  for (const l of pickItems(landed, now, postRetentionDays)) {
    const signal = toSignal(l, leaders);
    merged.push(signal);
    jobIds.set(signalKey(signal), l.jobId);
  }

  const storedByKey = new Map(stored.map((s) => [s.key, s]));
  const changed =
    merged.length !== stored.length ||
    merged.some((m) => {
      const s = storedByKey.get(signalKey(m));
      return !s || canonical(s.value) !== canonical(m.value);
    });
  if (changed) {
    await writeSignals(tx, company.id, "posts", merged, null, jobIds);
    await countMerge(tx, company.id);
    await tx.update(companies).set({ lastEnrichedAt: now }).where(eq(companies.id, company.id));
    ctx.logger.debug({ domain: company.domain, outcome: "changed" }, "posts merged");
    return "changed";
  }
  const outcome = (await updateProvenance(tx, merged, stored, jobIds)) ? "provenance" : "same";
  ctx.logger.debug({ domain: company.domain, outcome }, "posts merged");
  return outcome;
}

/** The company's stored leaders, at most 5. */
async function leadersOf(tx: Tx, companyId: string): Promise<{ name: string; role: LeaderRole }[]> {
  const rows = await tx
    .select({ value: signals.value })
    .from(signals)
    .where(and(eq(signals.companyId, companyId), eq(signals.type, "leader")))
    .orderBy(signals.key)
    .limit(MAX_LEADERS);
  return rows.map((r) => {
    const { name, role } = r.value as { name: string; role: LeaderRole };
    return { name, role };
  });
}
