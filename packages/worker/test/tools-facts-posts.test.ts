import { describe, expect, test } from "bun:test";
import { QuotaExhausted, RetryLater } from "@willy/harness";
import { toolCapability } from "@willy/shared/engine";
import { wikidataFacts } from "../src/plugins/facts/tools";
import hnFixture from "./fixtures/posts/hn-search.json";
import tavily from "./fixtures/providers/tavily-search.json";
import empty from "./fixtures/providers/wikidata-empty.json";
import org from "./fixtures/providers/wikidata-org.json";
import { baseConfig, call, failure, kinds, valueAt } from "./tool-helpers";
import { type Reply, router } from "./web-fakes";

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
      ["wikidata.industries", { items: [] }, "https://www.wikidata.org/wiki/Q4242"],
    ]);
  });

  test("no item answers the leaders and industries lists empty, citing the domain", async () => {
    const out = await call(
      "facts.wikidata",
      { domain: "Loman.example" },
      { fetch: fixedFetch(() => sparql(empty)) },
    );
    expect(out.findings.map((f) => [f.kind, f.value, f.source.url])).toEqual([
      ["wikidata.leaders", { items: [] }, "https://loman.example"],
      ["wikidata.industries", { items: [] }, "https://loman.example"],
    ]);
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

  test("industries are a list; an employee count of zero and a year out of range give no finding, no leaders an empty list", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const found = wikidataFacts(
      {
        id: "Q1",
        employees: 0,
        inception: "1500-01-01T00:00:00Z",
        leaders: [],
        industries: ["software", "security"],
      },
      "loman.example",
      at,
    );
    expect(found.map((f) => [f.kind, f.value])).toEqual([
      ["wikidata.leaders", { items: [] }],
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

  test("no results give no finding, even with an excluded domain", async () => {
    const none = fixedFetch(() => Response.json({ ...tavily, results: [] }));
    for (const excludeDomains of [["loman.example"], ["not a domain"], undefined]) {
      const out = await call(
        "web.search",
        { ...query, excludeDomains },
        {
          config: searchConfig,
          fetch: none,
        },
      );
      expect(out.findings).toEqual([]);
    }
  });

  test("a result whose URL a finding may not cite is skipped, and the rest are kept", async () => {
    const [first, second] = tavily.results;
    const odd = {
      ...tavily,
      results: [{ ...first, url: `https://x.example/${"a".repeat(2100)}` }, second],
    };
    const out = await call("web.search", query, {
      config: searchConfig,
      fetch: fixedFetch(() => Response.json(odd)),
    });
    const items = (valueAt(out, "search.results") as { items: { url: string }[] }).items;
    expect(items.map((i) => i.url)).toEqual(["https://news.example/2025/loman-board"]);
    expect(out.findings[0]?.source.url).toBe("https://news.example/2025/loman-board");
  });

  test("results that may all not be cited give no finding", async () => {
    const odd = {
      ...tavily,
      results: [{ ...tavily.results[0], url: `https://x.example/${"a".repeat(2100)}` }],
    };
    const out = await call("web.search", query, {
      config: searchConfig,
      fetch: fixedFetch(() => Response.json(odd)),
    });
    expect(out.findings).toEqual([]);
  });

  test("an exhausted quota is the tool's own", async () => {
    const limited = fixedFetch(() => new Response("", { status: 429 }));
    const err = await failure(call("web.search", query, { config: searchConfig, fetch: limited }));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe(toolCapability("web.search"));
  });
});

const feedXml = (name: string, count: number) =>
  `<?xml version="1.0"?><rss version="2.0"><channel>${Array.from(
    { length: count },
    (_, i) =>
      `<item><title>${name} ${i}</title><link>https://acme.example/${name}/${i}</link><pubDate>${new Date(
        Date.parse("2026-11-30T00:00:00Z") - i * 86_400_000,
      ).toUTCString()}</pubDate><description>Post ${i}</description></item>`,
  ).join("")}</channel></rss>`;

const rssReply = (body: string) =>
  new Response(body, { headers: { "content-type": "application/rss+xml" } });
const ROBOTS: Record<string, Reply> = {
  "https://acme.example/robots.txt": new Response("User-agent: *\nAllow: /\n"),
};
const fetched = (requested: string[]) => requested.filter((u) => !u.endsWith("robots.txt"));

describe("posts.feeds", () => {
  test("the first three fetchable feed links are read and their items become one finding", async () => {
    const feeds = [
      "https://www.linkedin.com/company/acme/feed",
      "https://acme.example/a.xml",
      "https://acme.example/b.xml",
      "https://acme.example/c.xml",
      "https://acme.example/d.xml",
    ];
    const { fetch, requested } = router({
      ...ROBOTS,
      "https://acme.example/a.xml": rssReply(feedXml("a", 2)),
      "https://acme.example/b.xml": rssReply(feedXml("b", 1)),
      "https://acme.example/c.xml": rssReply(feedXml("c", 1)),
    });
    const out = await call("posts.feeds", { domain: "acme.example", feeds }, { fetch });
    expect(fetched(requested)).toEqual(feeds.slice(1, 4));
    expect(kinds(out)).toEqual(["posts.feed"]);
    const items = (valueAt(out, "posts.feed") as { items: { title: string; platform: string }[] })
      .items;
    expect(items.map((i) => i.title)).toEqual(["a 0", "a 1", "b 0", "c 0"]);
    expect(out.findings[0]?.source.url).toBe("https://acme.example/a/0");
  });

  test("without feed links the four guessed paths are tried, and no items answer an empty list", async () => {
    const { fetch, requested } = router(ROBOTS);
    const out = await call("posts.feeds", { domain: "acme.example", feeds: [] }, { fetch });
    expect(fetched(requested)).toEqual(
      ["/feed", "/rss.xml", "/atom.xml", "/blog/feed"].map((p) => `https://acme.example${p}`),
    );
    expect(out.findings.map((f) => [f.kind, f.value, f.source.url])).toEqual([
      ["posts.feed", { items: [] }, "https://acme.example"],
    ]);
  });

  test("every feed failing is a retry for later", async () => {
    const down = new Response("", { status: 503 });
    const { fetch } = router({ ...ROBOTS, "https://acme.example/a.xml": down });
    const err = await failure(
      call(
        "posts.feeds",
        { domain: "acme.example", feeds: ["https://acme.example/a.xml"] },
        { fetch },
      ),
    );
    expect(err).toBeInstanceOf(RetryLater);
  });
});

describe("posts.hn", () => {
  test("stories linking to the domain become one finding citing the first story", async () => {
    const fetch = fixedFetch(() => Response.json(hnFixture));
    const out = await call("posts.hn", { domain: "loman.example" }, { fetch });
    expect(kinds(out)).toEqual(["posts.hn"]);
    const items = (valueAt(out, "posts.hn") as { items: { platform: string; url: string }[] })
      .items;
    expect(items).toHaveLength(10);
    expect(items[0]?.platform).toBe("hn");
    expect(out.findings[0]?.source.url).toBe(items[0]?.url);
  });

  test("a story whose link a finding may not cite is skipped, and the rest are kept", async () => {
    const hits = [
      { title: "Long", url: `https://loman.example/${"a".repeat(2100)}` },
      { title: "Short", url: "https://loman.example/short" },
    ];
    const out = await call(
      "posts.hn",
      { domain: "loman.example" },
      { fetch: fixedFetch(() => Response.json({ hits })) },
    );
    const items = (valueAt(out, "posts.hn") as { items: { url: string }[] }).items;
    expect(items.map((i) => i.url)).toEqual(["https://loman.example/short"]);
    expect(out.findings[0]?.source.url).toBe("https://loman.example/short");
  });

  test("no stories answer an empty list citing the domain", async () => {
    const out = await call(
      "posts.hn",
      { domain: "loman.example" },
      { fetch: fixedFetch(() => Response.json({ hits: [] })) },
    );
    expect(out.findings.map((f) => [f.value, f.source.url])).toEqual([
      [{ items: [] }, "https://loman.example"],
    ]);
  });

  test("a 429 is the tool's own exhausted quota", async () => {
    const err = await failure(
      call(
        "posts.hn",
        { domain: "loman.example" },
        { fetch: fixedFetch(() => new Response("", { status: 429 })) },
      ),
    );
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe(toolCapability("posts.hn"));
  });
});
