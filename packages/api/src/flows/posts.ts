import {
  type LeaderRole,
  POSTS_NODES,
  type PostItem,
  PostsNodeDataSchema,
  type Signal,
  type SiteData,
  signalKey,
} from "@willy/shared";
import { and, eq } from "drizzle-orm";
import { companies, signals } from "../db/schema";
import { evaluateOrDefer, writeSignals } from "../enrich/appliers";
import type { ApplyContext } from "../jobs/appliers";
import type { Tx } from "../jobs/queue";
import { markFitsStale } from "../qualify/stale";
import { canonical, updateProvenance } from "./merge";
import { loadResults } from "./results";
import { roleOf } from "./roles";
import { enqueueStep } from "./steps";

type PostSignal = Extract<Signal, { type: "post" }>;

const MAX_FEEDS = 3;
const MAX_URL = 2000;
const GUESSED_PATHS = ["/feed", "/rss.xml", "/atom.xml", "/blog/feed"];
const REFUSED_SITES = ["linkedin.com", "x.com", "twitter.com"];
const MAX_POSTS = 20;
const MAX_ITEMS = 30;
const MAX_LEADERS = 5;
const WINDOW_MONTHS = 12;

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

/** The feeds step's URLs: the first 3 stored feed links willy may fetch, else the four guessed paths on `https://<domain>`. */
export function feedUrls(siteData: SiteData | null, domain: string): string[] {
  const found = (siteData?.feeds ?? []).filter(fetchable).slice(0, MAX_FEEDS);
  return found.length > 0 ? found : GUESSED_PATHS.map((path) => `https://${domain}${path}`);
}

/** Queues the posts steps a new run asks at `priority`: the feeds step over the site's feed links and the Hacker News search. */
export async function queuePostsSteps(
  tx: Tx,
  company: { id: string; domain: string },
  now: Date,
  priority = 0,
): Promise<void> {
  const [row] = await tx
    .select({ siteData: companies.siteData })
    .from(companies)
    .where(eq(companies.id, company.id));
  if (!row) return;
  const payload = { urls: feedUrls(row.siteData, company.domain), maxFeeds: 3, maxItems: 10 };
  await enqueueStep(tx, company, "feeds", "feed_fetch", payload, now, { priority });
  await enqueueStep(tx, company, "hn", "hn_search", { domain: company.domain, max: 10 }, now, {
    priority,
  });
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

/** The items to keep: dated within the window or undated, newest first with undated last, one per URL, at most 20. */
function pickItems(landed: Landed[], now: Date): Landed[] {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - WINDOW_MONTHS);
  const recent = landed
    .filter((l) => !l.item.publishedAt || Date.parse(l.item.publishedAt) >= cutoff.getTime())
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

/** Re-merges the company's `post` signals from its stored posts nodes and leader signals: a changed key or value replaces them, re-evaluates the rules and marks the fits stale; a changed source updates them in place; never stamps. */
export async function mergePosts(
  tx: Tx,
  company: { id: string; domain: string },
  now: Date,
  ctx: ApplyContext,
): Promise<"changed" | "provenance" | "same"> {
  const rows = await loadResults(tx, company.id, POSTS_NODES);
  if (rows.length === 0) return "same";
  const landed = rows.flatMap((r) => {
    const parsed = PostsNodeDataSchema.safeParse(r.data);
    const items = parsed.success ? parsed.data.items.slice(0, MAX_ITEMS) : [];
    return items.map((item) => ({
      item: notAfter(item, r.landedAt),
      jobId: r.jobId,
      landedAt: r.landedAt,
    }));
  });
  const stored = await tx
    .select()
    .from(signals)
    .where(and(eq(signals.companyId, company.id), eq(signals.step, "posts")));
  const leaders = await leadersOf(tx, company.id);
  const merged: PostSignal[] = [];
  const jobIds = new Map<string, string | null>();
  for (const l of pickItems(landed, now)) {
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
    await writeSignals(tx, company, "posts", merged, null, now, jobIds);
    await evaluateOrDefer(tx, company, now, ctx);
    await markFitsStale(tx, company.id, now);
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
