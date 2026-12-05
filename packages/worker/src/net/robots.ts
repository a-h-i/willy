import {
  ROBOTS_KEEP_MS,
  ROBOTS_REVALIDATE_MS,
  ROBOTS_UNAVAILABLE_TTL_MS,
  type RobotsEntry,
  type RobotsResult,
  type RobotsStoreRequest,
} from "@willy/shared";
import { type FetchCtx, fetchFollowing } from "./web";

interface Rule {
  allow: boolean;
  path: string;
  pattern: RegExp;
  length: number;
}

export type RobotsRules = Rule[] | "allow-all" | "deny-all";

interface Robots {
  rules: RobotsRules;
  sitemaps: string[];
  /** robots.txt could not be read (an error, 5xx or 429), so every path is denied. */
  unavailable?: boolean;
  /** The robots.txt host name does not resolve. */
  unreachable?: boolean;
}

/** The URLs of the `Sitemap:` lines, which apply whatever the user-agent groups say. */
export function parseSitemaps(text: string): string[] {
  const urls: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*sitemap\s*:\s*(\S+)/i.exec(raw.replace(/#.*/, ""));
    if (match?.[1]) urls.push(match[1]);
  }
  return urls;
}

const AGENT = "willy";

const compile = (path: string): RegExp => {
  const anchored = path.endsWith("$");
  const body = (anchored ? path.slice(0, -1) : path)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`);
};

const ruleOf = (allow: boolean, path: string): Rule => ({
  allow,
  path,
  pattern: compile(path),
  length: path.length,
});

/** Rules of the `willy` group, else the `*` group; an empty Disallow allows everything. */
export function parseRobots(text: string): Rule[] {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let current: { agents: string[]; rules: Rule[] } | undefined;
  let collectingAgents = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (!collectingAgents || !current) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      collectingAgents = true;
    } else if ((field === "allow" || field === "disallow") && current) {
      collectingAgents = false;
      if (value) {
        current.rules.push(ruleOf(field === "allow", value));
      }
    } else {
      collectingAgents = false;
    }
  }
  const forAgent = (agent: string) =>
    groups.filter((g) => g.agents.includes(agent)).flatMap((g) => g.rules);
  const own = groups.some((g) => g.agents.includes(AGENT));
  return own ? forAgent(AGENT) : forAgent("*");
}

/** The longest matching rule wins and Allow wins a tie; no match allows. */
export function ruleAllows(rules: Rule[], path: string): boolean {
  let best: Rule | undefined;
  for (const rule of rules) {
    if (!rule.pattern.test(path)) continue;
    if (!best || rule.length > best.length || (rule.length === best.length && rule.allow)) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

/** Where robots.txt results are shared between workers. */
export interface RobotsStore {
  lookupRobots(origin: string, signal?: AbortSignal): Promise<RobotsEntry | null>;
  storeRobots(req: RobotsStoreRequest, signal?: AbortSignal): Promise<void>;
}

interface Validators {
  etag?: string;
  lastModified?: string;
}

/** A robots.txt result held in process: used until `revalidateAt`, revalidated until `expiresAt`. */
interface Cached {
  robots: Robots;
  validators: Validators;
  revalidateAt: number;
  expiresAt: number;
}

type Fetch =
  | { kind: "read"; robots: Robots; validators: Validators }
  | { kind: "not_modified" }
  | { kind: "unavailable"; robots: Robots };

const STORE_TIMEOUT_MS = 5000;

/** Origins one worker holds in process at most. */
const MAX_ORIGINS = 5000;

const toWire = (robots: Robots): RobotsResult => ({
  ...robots,
  rules: Array.isArray(robots.rules)
    ? robots.rules.map(({ allow, path }) => ({ allow, path }))
    : robots.rules,
});

const fromWire = ({
  etag,
  lastModified,
  revalidateAt,
  expiresAt,
  rules,
  ...rest
}: RobotsEntry): Cached => ({
  robots: {
    ...rest,
    rules: Array.isArray(rules) ? rules.map((r) => ruleOf(r.allow, r.path)) : rules,
  },
  validators: { etag, lastModified },
  revalidateAt: Date.parse(revalidateAt),
  expiresAt: Date.parse(expiresAt),
});

const conditional = (row: Cached | undefined): Record<string, string> => {
  if (!row || row.robots.unavailable) return {};
  const { etag, lastModified } = row.validators;
  if (etag) return { "if-none-match": etag };
  return lastModified ? { "if-modified-since": lastModified } : {};
};

async function fetchRobots(origin: string, ctx: FetchCtx, row: Cached | undefined): Promise<Fetch> {
  const headers = conditional(row);
  try {
    const res = await fetchFollowing(`${origin}/robots.txt`, ctx, { headers, crossSite: true });
    if (!res) return { kind: "read", robots: { rules: "deny-all", sitemaps: [] }, validators: {} };
    if (res.parked)
      return { kind: "read", robots: { rules: "allow-all", sitemaps: [] }, validators: {} };
    if (res.status === 304 && Object.keys(headers).length > 0) return { kind: "not_modified" };
    if (res.status >= 500 || res.status === 429) {
      return {
        kind: "unavailable",
        robots: { rules: "deny-all", sitemaps: [], unavailable: true },
      };
    }
    if (!res.ok)
      return { kind: "read", robots: { rules: "allow-all", sitemaps: [] }, validators: {} };
    const validators = {
      etag: res.headers?.get("etag") ?? undefined,
      lastModified: res.headers?.get("last-modified") ?? undefined,
    };
    return {
      kind: "read",
      robots: { rules: parseRobots(res.text), sitemaps: parseSitemaps(res.text) },
      validators,
    };
  } catch (err) {
    ctx.signal.throwIfAborted();
    ctx.log(`robots.txt unavailable (${err instanceof Error ? err.name : "error"})`);
    const robots: Robots = {
      rules: "deny-all",
      sitemaps: [],
      unavailable: true,
      unreachable: isDnsFailure(err),
    };
    return { kind: "unavailable", robots };
  }
}

const defined = (validators: Validators): Validators =>
  Object.fromEntries(Object.entries(validators).filter(([, v]) => v !== undefined));

/** robots.txt per origin, read once in process and shared through `store` when there is one. */
export class RobotsCache {
  private readonly entries = new Map<string, Promise<Cached>>();

  constructor(
    private readonly store: RobotsStore | null = null,
    private readonly now: () => number = Date.now,
    private readonly maxOrigins = MAX_ORIGINS,
  ) {}

  /** The origin's robots.txt, fetched only when neither this process nor the store holds a fresh copy. */
  async get(origin: string, ctx: FetchCtx): Promise<Robots> {
    return (await this.entry(origin, ctx)).robots;
  }

  /** When the origin's robots.txt is read again, while it is unavailable; else undefined. */
  async retryAt(origin: string, ctx: FetchCtx): Promise<Date | undefined> {
    const { robots, revalidateAt } = await this.entry(origin, ctx);
    return robots.unavailable ? new Date(revalidateAt) : undefined;
  }

  private async entry(origin: string, ctx: FetchCtx): Promise<Cached> {
    for (;;) {
      const pending = this.entries.get(origin);
      let held: Cached | undefined;
      if (pending) {
        try {
          held = await pending;
        } catch {
          ctx.signal.throwIfAborted();
          if (this.entries.get(origin) === pending) this.entries.delete(origin);
          continue;
        }
        if (this.now() < held.revalidateAt) return held;
        if (this.entries.get(origin) !== pending) continue;
      }
      const next = this.refresh(origin, ctx, held);
      this.entries.delete(origin);
      this.entries.set(origin, next);
      this.evict();
      try {
        return await next;
      } catch (err) {
        if (this.entries.get(origin) === next) this.entries.delete(origin);
        throw err;
      }
    }
  }

  private evict(): void {
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxOrigins) return;
      this.entries.delete(oldest);
    }
  }

  private async refresh(origin: string, ctx: FetchCtx, held: Cached | undefined): Promise<Cached> {
    let row = held && this.now() < held.expiresAt ? held : undefined;
    const found = await this.lookup(origin, ctx);
    if (found && this.now() < found.expiresAt) {
      if (this.now() < found.revalidateAt) return found;
      row = found;
    }
    const fetched = await fetchRobots(origin, ctx, row);
    const now = this.now();
    let cached: Cached;
    let req: RobotsStoreRequest;
    if (fetched.kind === "read") {
      const validators = defined(fetched.validators);
      cached = {
        robots: fetched.robots,
        validators,
        revalidateAt: now + ROBOTS_REVALIDATE_MS,
        expiresAt: now + ROBOTS_KEEP_MS,
      };
      const { unavailable: _, unreachable: __, ...robots } = toWire(fetched.robots);
      req = { outcome: "read", origin, robots, ...validators };
    } else if (fetched.kind === "not_modified" && row) {
      cached = {
        ...row,
        revalidateAt: now + ROBOTS_REVALIDATE_MS,
        expiresAt: now + ROBOTS_KEEP_MS,
      };
      req = { outcome: "not_modified", origin };
    } else {
      const robots: Robots =
        fetched.kind === "unavailable"
          ? fetched.robots
          : { rules: "deny-all", sitemaps: [], unavailable: true };
      const retry = now + ROBOTS_UNAVAILABLE_TTL_MS;
      cached =
        row && !row.robots.unavailable
          ? { ...row, revalidateAt: Math.min(retry, row.expiresAt) }
          : { robots, validators: {}, revalidateAt: retry, expiresAt: retry };
      req = { outcome: "unavailable", origin, robots: { ...toWire(robots), unavailable: true } };
    }
    await this.save(req, ctx);
    return cached;
  }

  private async lookup(origin: string, ctx: FetchCtx): Promise<Cached | undefined> {
    if (!this.store) return undefined;
    try {
      const entry = await this.store.lookupRobots(origin, this.deadline(ctx));
      return entry ? fromWire(entry) : undefined;
    } catch {
      ctx.signal.throwIfAborted();
      return undefined;
    }
  }

  private async save(req: RobotsStoreRequest, ctx: FetchCtx): Promise<void> {
    try {
      await this.store?.storeRobots(req, this.deadline(ctx));
    } catch {
      ctx.signal.throwIfAborted();
    }
  }

  private deadline(ctx: FetchCtx): AbortSignal {
    return AbortSignal.any([ctx.signal, AbortSignal.timeout(STORE_TIMEOUT_MS)]);
  }
}

const perCtx = new WeakMap<object, RobotsCache>();

/** True when the request failed because the host name does not resolve. */
export function isDnsFailure(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | undefined)?.code;
  return (
    code(err) === "ENOTFOUND" ||
    code((err as { cause?: unknown } | undefined)?.cause) === "ENOTFOUND"
  );
}

function cacheOf(ctx: FetchCtx): RobotsCache {
  let cache = ctx.robots ?? perCtx.get(ctx);
  if (!cache) {
    cache = new RobotsCache();
    perCtx.set(ctx, cache);
  }
  return cache;
}

function robotsOf(baseUrl: string, ctx: FetchCtx): Promise<Robots> {
  return cacheOf(ctx).get(new URL(baseUrl).origin, ctx);
}

/** The sitemap URLs robots.txt on the site's origin lists. */
export async function robotsSitemaps(baseUrl: string, ctx: FetchCtx): Promise<string[]> {
  return (await robotsOf(baseUrl, ctx)).sitemaps;
}

/** Whether willy may fetch `path` on the site's origin; robots.txt is fetched once per origin while cached. */
export async function robotsAllows(baseUrl: string, path: string, ctx: FetchCtx): Promise<boolean> {
  const { rules } = await robotsOf(baseUrl, ctx);
  if (rules === "allow-all") return true;
  if (rules === "deny-all") return false;
  return ruleAllows(rules, path);
}

/** True when robots.txt on the site's origin could not be read, as opposed to read and disallowing. */
export async function robotsUnavailable(baseUrl: string, ctx: FetchCtx): Promise<boolean> {
  return (await robotsOf(baseUrl, ctx)).unavailable === true;
}

/** When robots.txt on the site's origin is read again, while it is unavailable; else undefined. */
export async function robotsRetryAt(baseUrl: string, ctx: FetchCtx): Promise<Date | undefined> {
  return cacheOf(ctx).retryAt(new URL(baseUrl).origin, ctx);
}

/** True when the robots.txt host name does not resolve, as opposed to a server failing to answer. */
export async function robotsUnreachable(baseUrl: string, ctx: FetchCtx): Promise<boolean> {
  return (await robotsOf(baseUrl, ctx)).unreachable === true;
}
