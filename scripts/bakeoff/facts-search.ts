// One frozen Tavily company search per exported company; spends one credit each.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SearchTavilyResult } from "../../packages/shared/src/index";
import type { FactsCase } from "../../packages/worker/src/bakeoff/facts";
import { searchQuery } from "../../packages/worker/src/bakeoff/facts";
import { createCooldowns } from "../../packages/worker/src/cooldowns";
import { createTavilyLimiter, tavilySearch } from "../../packages/worker/src/search/tavily";
import { parse } from "./args";

const { out, values } = parse(["confirm-credits"], []);
const target = join(out, "facts-search.json");
if (existsSync(target)) throw new Error("facts-search.json exists; it is frozen");
const cases = JSON.parse(await Bun.file(join(out, "facts-companies.json")).text()) as FactsCase[];
const confirmed = Number(values["confirm-credits"]);
if (!Number.isInteger(confirmed) || confirmed < cases.length) {
  throw new Error(`--confirm-credits ${cases.length} is required: one credit per company`);
}
const token = process.env.WILLY_TAVILY_API_TOKEN?.trim();
if (!token) throw new Error("WILLY_TAVILY_API_TOKEN is required");

const deps = {
  token,
  fetch,
  signal: new AbortController().signal,
  limiter: createTavilyLimiter({ rpm: 30, rpd: null }),
  cooldowns: createCooldowns(),
};

interface Entry {
  domain: string;
  query: string;
  results: SearchTavilyResult["results"];
  credits: number;
  error?: string;
}

const entries: Entry[] = [];
for (const c of cases) {
  const query = searchQuery(c.name, c.domain);
  try {
    const r = await tavilySearch({ query, maxResults: 5, excludeDomains: [c.domain] }, deps);
    entries.push({ domain: c.domain, query, results: r.results, credits: r.credits });
  } catch (e) {
    const message =
      e instanceof Error ? e.message.replaceAll(token, "[redacted]").slice(0, 200) : "failed";
    throw new Error(
      `search stopped at ${c.domain} after ${entries.length} companies, nothing written: ${message}`,
    );
  }
}
await Bun.write(target, JSON.stringify(entries, null, 2));
console.log(
  `searched ${entries.length} companies: ${entries.reduce((n, e) => n + e.results.length, 0)} results, ${entries.reduce((n, e) => n + e.credits, 0)} credits`,
);
