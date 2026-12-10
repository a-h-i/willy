import { RetryLater } from "@willy/harness";
import type { Signal, StatusVendor } from "@willy/shared";
import type { z } from "zod";
import { isDnsFailure, robotsAllows, robotsRetryAt, robotsUnreachable } from "../../net/robots";
import { type FetchCtx, fetchFollowing, sameSite } from "../../net/web";
import { type RssChannel, rssChannel } from "../feed";
import { STEPS } from "../step-schemas";
import { nameGuesses, stamper } from "./common";
import { neverFetched } from "./sitemap";

type Job = (typeof STEPS)["enrich_status"];
export type StatusCtx = FetchCtx;

/** Thrown when no page gave a signal and a probe or robots.txt answered 5xx or 429, so the job retries. */
export class StatusUnavailableError extends RetryLater {}

const MAX_CANDIDATES = 4;
const MAX_GUESSES = 2;
const MAX_ENTRIES = 200;
const PAGE_BYTES = 256 * 1024;
const TIMEOUT_MS = 20_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const HTML = /^(text\/html|application\/xhtml\+xml)\b/i;
const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;

const VENDOR_LABELS: Record<StatusVendor, string> = {
  statuspage: "Statuspage",
  betterstack: "Better Stack",
  incidentio: "incident.io",
};

interface Entry {
  id: string;
  start: Date;
  end?: Date;
}

interface Counts {
  incidents30: number;
  incidents90: number;
  lastIncidentDays: number | null;
  longestHours90: number | null;
}

interface Read {
  entries: Entry[];
  /** The feed's own page link, when its format has one. */
  link?: string;
}

/** The entries that started no more than a day after `now`. */
const started = (all: Entry[], now: Date) =>
  all.filter((e) => e.start.getTime() <= now.getTime() + DAY_MS);

/** Counts entries in the 30 and 90 days before `now`. */
function countEntries(entries: Entry[], now: Date): Counts {
  const t = now.getTime();
  const within = (days: number) => entries.filter((e) => e.start.getTime() >= t - days * DAY_MS);
  const recent = within(90);
  const newest = Math.max(...entries.map((e) => e.start.getTime()));
  const durations = recent.flatMap((e) =>
    e.end && e.end.getTime() >= e.start.getTime() ? [e.end.getTime() - e.start.getTime()] : [],
  );
  return {
    incidents30: within(30).length,
    incidents90: recent.length,
    lastIncidentDays: entries.length > 0 ? Math.max(0, Math.floor((t - newest) / DAY_MS)) : null,
    longestHours90: durations.length > 0 ? Math.ceil(Math.max(...durations) / HOUR_MS) : null,
  };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const UPDATE =
  /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s*,\s*(\d{1,2})\s*:\s*(\d{2})\s+UTC\s+(Investigating|Identified|Update|Monitoring|Resolved|Postmortem|Scheduled|In progress|Verifying|Completed)\s+-\s/g;
const MAINTENANCE = new Set(["Scheduled", "In progress", "Verifying", "Completed"]);

const dateOf = (raw: string | undefined): Date | undefined => {
  const at = raw ? new Date(raw) : undefined;
  return at && !Number.isNaN(at.getTime()) ? at : undefined;
};

/** One Statuspage item: its updates read from the description, the first as start and the first Resolved as end. */
function statuspageEntry(
  item: RssChannel["items"][number],
  index: number,
  now: Date,
): Entry | "maintenance" | undefined {
  const published = dateOf(item.pubDate);
  const reference = published ?? now;
  const updates = [...item.description.matchAll(UPDATE)].map((m) => {
    const [, month, day, hour, minute, status] = m as unknown as string[] & [string];
    const at = (year: number) =>
      Date.UTC(
        year,
        MONTHS.indexOf((month ?? "").toLowerCase()),
        Number(day),
        Number(hour),
        Number(minute),
      );
    const year = reference.getUTCFullYear();
    const gap = (time: number) => Math.abs(time - reference.getTime());
    const time = [at(year - 1), at(year), at(year + 1)].reduce((a, b) => (gap(b) < gap(a) ? b : a));
    return { at: new Date(time), status: status ?? "" };
  });
  if (updates.some((u) => MAINTENANCE.has(u.status))) return "maintenance";
  const id = item.link ?? item.guid ?? `item-${index}`;
  if (updates.length === 0) return published ? { id, start: published } : undefined;
  const start = new Date(Math.min(...updates.map((u) => u.at.getTime())));
  const resolved = updates.filter((u) => u.status === "Resolved").map((u) => u.at);
  const end =
    resolved.length > 0 ? new Date(Math.min(...resolved.map((d) => d.getTime()))) : undefined;
  return { id, start, ...(end ? { end } : {}) };
}

function readStatuspage(text: string, now: Date): Read | undefined {
  const channel = rssChannel(text, MAX_ENTRIES);
  if (!channel) return undefined;
  const entries = channel.items.map((item, i) => statuspageEntry(item, i, now));
  const history = /Incident History$/i.test(channel.title);
  const hasUpdates = channel.items.some((i) => new RegExp(UPDATE.source).test(i.description));
  if (!history && !hasUpdates) return undefined;
  return {
    entries: entries.filter((e): e is Entry => typeof e === "object"),
    link: channel.link,
  };
}

const ULID_PATH = /\/incidents\/[0-9A-Z]{26}\/?$/;

const pathOf = (link: string): string | undefined => {
  try {
    return new URL(link, "https://x.invalid").pathname;
  } catch {
    return undefined;
  }
};

function readIncidentIo(text: string): Read | undefined {
  const channel = rssChannel(text, MAX_ENTRIES);
  if (!channel) return undefined;
  const marked = /incident\.io/i.test(channel.generator ?? "");
  const shaped =
    channel.items.length > 0 &&
    channel.items.every((i) => i.link !== undefined && ULID_PATH.test(pathOf(i.link) ?? ""));
  if (!marked && !shaped) return undefined;
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const item of channel.items) {
    const start = dateOf(item.pubDate);
    const id = item.link ?? item.guid;
    if (!start || !id || pathOf(id) === undefined || seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, start });
  }
  return { entries, link: channel.link };
}

interface BetterStackReport {
  id?: unknown;
  type?: unknown;
  attributes?: { report_type?: unknown; starts_at?: unknown; ends_at?: unknown };
}

function readBetterStack(text: string): Read | undefined {
  let doc: { data?: { type?: unknown }; included?: unknown };
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (doc?.data?.type !== "status_page" || !Array.isArray(doc.included)) return undefined;
  const seen = new Set<string>();
  const entries: Entry[] = [];
  const reports = (doc.included as BetterStackReport[]).filter(
    (raw) => raw?.type === "status_report" && raw.attributes?.report_type !== "maintenance",
  );
  for (const raw of reports.slice(0, MAX_ENTRIES)) {
    const id = String(raw.id ?? "");
    const start = dateOf(
      typeof raw.attributes?.starts_at === "string" ? raw.attributes.starts_at : undefined,
    );
    if (!id || !start || seen.has(id)) continue;
    seen.add(id);
    const end = dateOf(
      typeof raw.attributes?.ends_at === "string" ? raw.attributes.ends_at : undefined,
    );
    entries.push({ id, start, ...(end ? { end } : {}) });
  }
  return { entries };
}

interface Probe {
  vendor: StatusVendor;
  path: string;
  accept: RegExp;
  maxBytes: number;
  read: (text: string, now: Date) => Read | undefined;
}

const PROBES: Probe[] = [
  {
    vendor: "statuspage",
    path: "/history.rss",
    accept: /xml/i,
    maxBytes: 1 << 20,
    read: readStatuspage,
  },
  {
    vendor: "betterstack",
    path: "/index.json",
    accept: /json/i,
    maxBytes: 2 << 20,
    read: readBetterStack,
  },
  {
    vendor: "incidentio",
    path: "/feed.rss",
    accept: /xml/i,
    maxBytes: 1 << 20,
    read: readIncidentIo,
  },
];

interface Candidate {
  url: string;
  guessed: boolean;
}

function candidatesOf(payload: z.infer<Job["payload"]>): Candidate[] {
  const domain = payload.domain.toLowerCase().replace(/^www\./, "");
  const all: Candidate[] = [
    ...payload.statusLinks.filter((l) => !neverFetched(l)).map((url) => ({ url, guessed: false })),
    { url: `https://status.${domain}/`, guessed: false },
    ...nameGuesses(payload.domain, payload.name, SLUG)
      .slice(0, MAX_GUESSES)
      .map((slug) => ({ url: `https://${slug}.statuspage.io/`, guessed: true })),
  ];
  const origins = new Set<string>();
  return all
    .filter((c) => {
      try {
        const origin = new URL(c.url).origin;
        if (origins.has(origin)) return false;
        origins.add(origin);
        return true;
      } catch {
        return false;
      }
    })
    .slice(0, MAX_CANDIDATES);
}

const plural = (n: number) => `${n} incident${n === 1 ? "" : "s"}`;

/** Reads a company's public status page history (Statuspage, Better Stack or incident.io) into at most one status_history signal. */
export async function enrichStatus(
  payload: z.infer<Job["payload"]>,
  run: StatusCtx,
): Promise<z.infer<Job["result"]>> {
  const ctx: StatusCtx = { ...run, leadSite: payload.domain };
  const probeCtx: StatusCtx = { ...ctx, leadSite: undefined };
  const stamp = stamper("status", new Date().toISOString());
  const now = new Date();
  let unavailable = false;
  let retryAt: Date | undefined;

  const guard = async (url: string) => {
    if (neverFetched(url)) return false;
    const { pathname, search } = new URL(url);
    if (await robotsAllows(url, pathname + search, ctx)) return true;
    const retry = await robotsRetryAt(url, ctx);
    if (retry && !(await robotsUnreachable(url, ctx))) {
      unavailable = true;
      if (!retryAt || retry > retryAt) retryAt = retry;
    }
    return false;
  };

  const fetchOne = async (url: string, c: FetchCtx, opts: Parameters<typeof fetchFollowing>[2]) => {
    try {
      return await fetchFollowing(url, c, { beforeHop: guard, timeoutMs: TIMEOUT_MS, ...opts });
    } catch (err) {
      ctx.signal.throwIfAborted();
      if (!isDnsFailure(err)) unavailable = true;
      return null;
    }
  };

  const candidates = candidatesOf(payload);
  for (const [ordinal, candidate] of candidates.entries()) {
    const page = await fetchOne(candidate.url, ctx, {
      accept: HTML,
      maxBytes: PAGE_BYTES,
      crossSite: true,
    });
    if (!page || page.parked || !page.ok) {
      ctx.log(`status candidate ${ordinal + 1}: no page`);
      continue;
    }
    const origin = new URL(page.url).origin;
    for (const probe of candidate.guessed ? PROBES.slice(0, 1) : PROBES) {
      const res = await fetchOne(`${origin}${probe.path}`, probeCtx, {
        accept: probe.accept,
        maxBytes: probe.maxBytes,
        crossSite: false,
      });
      if (!res) continue;
      if (res.status >= 500 || res.status === 429) unavailable = true;
      if (!res.ok) continue;
      const read = probe.read(res.text, now);
      if (!read) continue;
      if (candidate.guessed && !(read.link && sameSite(read.link, payload.domain))) {
        ctx.log(
          `status candidate ${ordinal + 1}: ${probe.vendor} feed links another site, dropped`,
        );
        continue;
      }
      ctx.log(`status candidate ${ordinal + 1}: ${probe.vendor} read`);
      const entries = started(read.entries, now);
      const counts = countEntries(entries, now);
      const capped = probe.vendor === "statuspage" ? ", feed holds the last 25" : "";
      const value = { vendor: probe.vendor, ...counts };
      const signal: Signal = {
        type: "status_history",
        ...stamp(page.url, "strong"),
        evidence: `${VENDOR_LABELS[probe.vendor]}, ${plural(entries.length)} read${capped}`,
        value,
      };
      return STEPS.enrich_status.result.parse({ signals: [signal] });
    }
    ctx.log(`status candidate ${ordinal + 1}: no readable feed`);
  }
  if (unavailable)
    throw new StatusUnavailableError("a status page or its robots.txt was unavailable", retryAt);
  return STEPS.enrich_status.result.parse({ signals: [] });
}
