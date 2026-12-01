import { type FetchCtx, fetchFollowing } from "./web";

interface Rule {
  allow: boolean;
  pattern: RegExp;
  length: number;
}

export type RobotsRules = Rule[] | "allow-all" | "deny-all";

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

const cache = new WeakMap<object, Map<string, Promise<RobotsRules>>>();

async function loadRules(origin: string, ctx: FetchCtx): Promise<RobotsRules> {
  try {
    const res = await fetchFollowing(`${origin}/robots.txt`, ctx);
    if (!res) return "deny-all";
    if (res.status >= 500 || res.status === 429) return "deny-all";
    if (!res.ok) return "allow-all";
    return parseRobots(res.text);
  } catch (err) {
    ctx.signal.throwIfAborted();
    ctx.log(`robots.txt for ${origin} unavailable: ${err instanceof Error ? err.message : err}`);
    return "deny-all";
  }
}

/** Whether willy may fetch `path` on the site's origin; robots.txt is fetched once per ctx and origin. */
export async function robotsAllows(baseUrl: string, path: string, ctx: FetchCtx): Promise<boolean> {
  const origin = new URL(baseUrl).origin;
  let perOrigin = cache.get(ctx);
  if (!perOrigin) {
    perOrigin = new Map();
    cache.set(ctx, perOrigin);
  }
  let rules = perOrigin.get(origin);
  if (!rules) {
    rules = loadRules(origin, ctx);
    perOrigin.set(origin, rules);
  }
  const resolved = await rules;
  if (resolved === "allow-all") return true;
  if (resolved === "deny-all") return false;
  return ruleAllows(resolved, path);
}
