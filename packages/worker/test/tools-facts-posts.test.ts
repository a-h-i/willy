import { describe, expect, test } from "bun:test";
import { QuotaExhausted } from "@willy/harness";
import { toolCapability } from "@willy/shared/engine";
import { wikidataFacts } from "../src/plugins/facts/tools";
import tavily from "./fixtures/providers/tavily-search.json";
import empty from "./fixtures/providers/wikidata-empty.json";
import org from "./fixtures/providers/wikidata-org.json";
import { baseConfig, call, failure, kinds, valueAt } from "./tool-helpers";

const sparql = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/sparql-results+json" },
  });
const fixedFetch = (respond: () => Response) => (async () => respond()) as unknown as typeof fetch;

describe("facts.wikidata", () => {
  test("an organisation item becomes team size, headquarters, founded and leaders findings citing it", async () => {
    const out = await call(
      "facts.wikidata",
      { domain: "loman.example" },
      { fetch: fixedFetch(() => sparql(org)) },
    );
    expect(out.findings.map((f) => [f.kind, f.value, f.source.url])).toEqual([
      [
        "wikidata.team_size",
        { count: 85, asOf: "2024-06-30" },
        "https://www.wikidata.org/wiki/Q4242",
      ],
      ["wikidata.headquarters", { country: "US" }, "https://www.wikidata.org/wiki/Q4242"],
      ["wikidata.founded", { year: 1949 }, "https://www.wikidata.org/wiki/Q4242"],
      [
        "wikidata.leaders",
        {
          items: [
            { name: "Biff Loman", role: "ceo" },
            { name: "Willy Loman", role: "founder" },
            { name: "Ben Loman", role: "founder" },
          ],
        },
        "https://www.wikidata.org/wiki/Q4242",
      ],
    ]);
  });

  test("no item gives no findings", async () => {
    const out = await call(
      "facts.wikidata",
      { domain: "loman.example" },
      { fetch: fixedFetch(() => sparql(empty)) },
    );
    expect(out.findings).toEqual([]);
  });

  test("a 429 is the tool's own exhausted quota with the Retry-After time", async () => {
    const limited = () => new Response("slow", { status: 429, headers: { "Retry-After": "120" } });
    const err = await failure(
      call("facts.wikidata", { domain: "loman.example" }, { fetch: fixedFetch(limited) }),
    );
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe(toolCapability("facts.wikidata"));
    expect((err as QuotaExhausted).opts.retryAfter).toBeInstanceOf(Date);
  });

  test("industries are a list; an employee count of zero, a year out of range and no leaders give no finding", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const found = wikidataFacts(
      {
        id: "Q1",
        employees: 0,
        inception: "1500-01-01T00:00:00Z",
        leaders: [],
        industries: ["software", "security"],
      },
      at,
    );
    expect(found.map((f) => [f.kind, f.value])).toEqual([
      ["wikidata.industries", { items: ["software", "security"] }],
    ]);
  });
});

const searchConfig = baseConfig({ WILLY_TAVILY_API_TOKEN: "tvly-test" });
const query = { query: '"Loman Brothers" loman.example company', maxResults: 5 };

describe("web.search", () => {
  test("results become one finding with the provider, citing the first result", async () => {
    const seen: string[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(`${String(input)} ${String(init?.body)}`);
      return new Response(JSON.stringify(tavily), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    const out = await call(
      "web.search",
      { ...query, excludeDomains: ["loman.example"] },
      { config: searchConfig, fetch },
    );
    expect(kinds(out)).toEqual(["search.results"]);
    const value = valueAt(out, "search.results") as {
      query: string;
      provider: string;
      items: { url: string; title: string; snippet: string; text: string | null }[];
    };
    expect(value.query).toBe(query.query);
    expect(value.provider).toBe("tavily");
    expect(value.items.map((i) => i.url)).toEqual([
      "https://directory.example/companies/loman-brothers",
      "https://news.example/2025/loman-board",
    ]);
    expect(value.items[0]?.text).toContain("Employees: 85");
    expect(value.items[1]?.text).toBeNull();
    expect(out.findings[0]?.source.url).toBe("https://directory.example/companies/loman-brothers");
    expect(out.usage).toBeUndefined();
    expect(seen[0]).toContain("loman.example");
  });

  test("page text is cut to 3000 characters", async () => {
    const long = { ...tavily, results: [{ ...tavily.results[0], raw_content: "x".repeat(9000) }] };
    const out = await call("web.search", query, {
      config: searchConfig,
      fetch: fixedFetch(() => Response.json(long)),
    });
    const items = (valueAt(out, "search.results") as { items: { text: string }[] }).items;
    expect(items[0]?.text).toHaveLength(3000);
  });

  test("no results cite the first excluded domain, or give no finding without one", async () => {
    const none = fixedFetch(() => Response.json({ ...tavily, results: [] }));
    const cited = await call(
      "web.search",
      { ...query, excludeDomains: ["loman.example"] },
      { config: searchConfig, fetch: none },
    );
    expect(cited.findings.map((f) => [f.value, f.source.url])).toEqual([
      [{ query: query.query, provider: "tavily", items: [] }, "https://loman.example"],
    ]);
    const bare = await call("web.search", query, { config: searchConfig, fetch: none });
    expect(bare.findings).toEqual([]);
  });

  test("an exhausted quota is the tool's own", async () => {
    const limited = fixedFetch(() => new Response("", { status: 429 }));
    const err = await failure(call("web.search", query, { config: searchConfig, fetch: limited }));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe(toolCapability("web.search"));
  });
});
