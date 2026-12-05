import { type FetchCtx, fetchFollowing } from "./web";

interface Rule {
  allow: boolean;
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
        current.rules.push({
          allow: field === "allow",
          pattern: compile(value),
          length: value.length,
        });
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

const cache = new WeakMap<object, Map<string, Promise<Robots>>>();

async function loadRobots(origin: string, ctx: FetchCtx): Promise<Robots> {
  try {
    const res = await fetchFollowing(`${origin}/robots.txt`, ctx);
    if (!res) return { rules: "deny-all", sitemaps: [] };
    if (res.parked) return { rules: "allow-all", sitemaps: [] };
    if (res.status >= 500 || res.status === 429) {
      return { rules: "deny-all", sitemaps: [], unavailable: true };
    }
    if (!res.ok) return { rules: "allow-all", sitemaps: [] };
    return { rules: parseRobots(res.text), sitemaps: parseSitemaps(res.text) };
  } catch (err) {
    ctx.signal.throwIfAborted();
    ctx.log(`robots.txt unavailable (${err instanceof Error ? err.name : "error"})`);
    return { rules: "deny-all", sitemaps: [], unavailable: true, unreachable: isDnsFailure(err) };
  }
}

/** True when the request failed because the host name does not resolve. */
export function isDnsFailure(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | undefined)?.code;
  return (
    code(err) === "ENOTFOUND" ||
    code((err as { cause?: unknown } | undefined)?.cause) === "ENOTFOUND"
  );
}

function robotsOf(baseUrl: string, ctx: FetchCtx): Promise<Robots> {
  const origin = new URL(baseUrl).origin;
  let perOrigin = cache.get(ctx);
  if (!perOrigin) {
    perOrigin = new Map();
    cache.set(ctx, perOrigin);
  }
  let robots = perOrigin.get(origin);
  if (!robots) {
    robots = loadRobots(origin, ctx);
    perOrigin.set(origin, robots);
  }
  return robots;
}

/** The sitemap URLs robots.txt on the site's origin lists. */
export async function robotsSitemaps(baseUrl: string, ctx: FetchCtx): Promise<string[]> {
  return (await robotsOf(baseUrl, ctx)).sitemaps;
}

/** Whether willy may fetch `path` on the site's origin; robots.txt is fetched once per ctx and origin. */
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

/** True when the robots.txt host name does not resolve, as opposed to a server failing to answer. */
export async function robotsUnreachable(baseUrl: string, ctx: FetchCtx): Promise<boolean> {
  return (await robotsOf(baseUrl, ctx)).unreachable === true;
}
