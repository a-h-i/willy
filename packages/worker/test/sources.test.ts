import { describe, expect, test } from "bun:test";
import { sourceRun } from "../src/handlers/source-run";
import type { SourceCtx } from "../src/plugins/sources/common";
import { discoverHn } from "../src/plugins/sources/hn";
import { discoverList, parseCsv, parseMarkdownTable } from "../src/plugins/sources/list";
import { batchStart, discoverYc } from "../src/plugins/sources/yc";

const dir = `${import.meta.dir}/fixtures/sources`;
const fixture = (name: string) => Bun.file(`${dir}/${name}`).text();
const signal = new AbortController().signal;
const log = () => {};

/** A fetch stub answering from a URL-substring -> body map. */
function stub(routes: Record<string, string>, requested: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    return key === undefined
      ? new Response("not found", { status: 404 })
      : new Response(routes[key]);
  }) as unknown as typeof fetch;
}

const listConfig = {
  format: "markdown" as const,
  url: "https://lists.example/list.md",
  columns: { name: "company", domain: "Domain", country: "Headquarters", tags: "Tech stack" },
  extraColumns: ["Work mode"],
};

describe("yc", () => {
  test("yc maps fields to candidate facts", async () => {
    const f = stub({ "all.json": await fixture("yc-all.json") });
    const out = await discoverYc({}, { signal, log, fetch: f, spacingMs: 0 });
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({
      name: "Alpha Labs",
      url: "https://alpha-labs.example",
      domain: "alpha-labs.example",
      sourceUrl: "https://www.ycombinator.com/companies/alpha-labs",
      facts: {
        teamSize: 12,
        regions: ["Europe", "Remote"],
        batch: "Winter 2024",
        postedAt: "2024-01-01T00:00:00.000Z",
        isHiring: true,
        status: "active",
        tags: ["B2B", "Security"],
      },
    });
    expect(out[1]?.domain).toBe("beta-works.example");
    expect(out[1]?.sourceUrl).toBe("https://www.ycombinator.com/companies/beta-works");
    expect(out[1]?.facts.status).toBe("acquired");
    expect(out[1]?.facts.postedAt).toBe("2023-06-01T00:00:00.000Z");
  });

  test("a batch becomes the start of its season, and an unknown batch gives no date", () => {
    expect(batchStart("Spring 2025")).toBe("2025-04-01T00:00:00.000Z");
    expect(batchStart("Fall 2024")).toBe("2024-09-01T00:00:00.000Z");
    expect(batchStart("W24")).toBe("2024-01-01T00:00:00.000Z");
    expect(batchStart("S23")).toBe("2023-06-01T00:00:00.000Z");
    expect(batchStart("X25")).toBe("2025-04-01T00:00:00.000Z");
    expect(batchStart("F24")).toBe("2024-09-01T00:00:00.000Z");
    expect(batchStart("Unspecified")).toBeUndefined();
    expect(batchStart("IK12")).toBeUndefined();
  });
});

describe("hacker news", () => {
  test("show hn keeps url and post date", async () => {
    const requested: string[] = [];
    const f = stub({ search_by_date: await fixture("hn-show.json") }, requested);
    const out = await discoverHn({ mode: "show_hn" }, { signal, log, fetch: f, spacingMs: 0 });
    expect(out.map((c) => c.name)).toEqual(["Gadget Forge", "Foo"]);
    expect(out[0]).toMatchObject({
      url: "https://gadget-forge.example",
      domain: "gadget-forge.example",
      sourceUrl: "https://news.ycombinator.com/item?id=1001",
      facts: { postedAt: "2026-11-28T10:00:00.000Z" },
    });
    expect(requested[0]).toContain("tags=show_hn");
    expect(requested[0]).toContain("hitsPerPage=100");
  });

  test("who is hiring parses company, location and url, skips comments without url", async () => {
    const f = stub({
      "tags=story,author_whoishiring": await fixture("hn-hiring-thread.json"),
      "items/2001": await fixture("hn-hiring-comments.json"),
    });
    const out = await discoverHn(
      { mode: "who_is_hiring" },
      { signal, log, fetch: f, spacingMs: 0 },
    );
    expect(out.map((c) => c.name)).toEqual(["Acme Widgets", "Globex Test"]);
    expect(out[0]).toMatchObject({
      url: "https://acme-widgets.example/jobs?a=1&b=2",
      sourceUrl: "https://news.ycombinator.com/item?id=3001",
      facts: {
        regions: ["London, UK", "REMOTE"],
        postedAt: "2026-11-01T16:00:00.000Z",
        extra: { remote: "true" },
      },
    });
    expect(out[1]?.url).toBe("https://globex-test.example");
    expect(out[1]?.facts.regions).toEqual(["Berlin, Germany"]);
    expect(out[1]?.facts.extra).toBeUndefined();
  });
});

describe("list", () => {
  test("markdown list maps columns and extracts link domains", async () => {
    const f = stub({ "list.md": await fixture("list.md") });
    const out = await discoverList(listConfig, { signal, log, fetch: f, spacingMs: 0 });
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({
      name: "Orbit Test",
      url: "https://orbit-test.example",
      domain: "orbit-test.example",
      sourceUrl: "https://lists.example/list.md",
      facts: { country: "Portugal", tags: ["Go", "Rust"], extra: { "Work mode": "Remote" } },
    });
    expect(out[1]).toMatchObject({
      name: "Plain Co",
      url: "https://example-plain.test",
      domain: "example-plain.test",
      facts: { tags: ["Python", "Django"] },
    });
  });

  test("csv list maps columns", async () => {
    const f = stub({ "list.csv": await fixture("list.csv") });
    const out = await discoverList(
      { ...listConfig, format: "csv", url: "https://lists.example/list.csv" },
      { signal, log, fetch: f, spacingMs: 0 },
    );
    expect(out.map((c) => c.name)).toEqual(["Quote, Inc.", 'Multi\nLine "Co"']);
    expect(out[0]?.facts).toEqual({
      country: "France",
      tags: ["Go", "Rust"],
      extra: { "Work mode": "Remote" },
    });
    expect(out[1]?.domain).toBe("example-multi.test");
  });

  test("a configured column missing from the header fails with a clear message", async () => {
    const f = stub({ "list.md": await fixture("list.md") });
    const config = { ...listConfig, columns: { ...listConfig.columns, name: "Nope" } };
    await expect(discoverList(config, { signal, log, fetch: f, spacingMs: 0 })).rejects.toThrow(
      'column "Nope" not found',
    );
  });
});

describe("hardening", () => {
  const hiring = (comments: unknown[]) =>
    stub({
      "tags=story,author_whoishiring": JSON.stringify({
        nbPages: 1,
        hits: [
          {
            objectID: "9",
            title: "Ask HN: Who is hiring? (X)",
            created_at: "2026-11-01T00:00:00.000Z",
          },
        ],
      }),
      "items/9": JSON.stringify({
        id: 9,
        created_at: "2026-11-01T00:00:00.000Z",
        children: comments,
      }),
    });
  const ctxOf = (f: typeof fetch): SourceCtx => ({ signal, log, fetch: f, spacingMs: 0 });
  const comment = (id: number | undefined, text: string, children?: unknown[]) => ({
    ...(id === undefined ? {} : { id }),
    created_at: "2026-11-01T00:00:00.000Z",
    text,
    children,
  });

  test("a long whitespace line parses quickly", () => {
    const start = performance.now();
    const rows = parseMarkdownTable(`| a | b |\n|---|---|\n| x |${" ".repeat(200_000)}\n`);
    expect(performance.now() - start).toBeLessThan(100);
    expect(rows).toHaveLength(2);
  });

  test("an out-of-range entity is kept as text", async () => {
    const f = hiring([
      comment(1, 'Acme &#99999999; | Remote<p><a href="https://acme.example">x</a>'),
    ]);
    const out = await discoverHn({ mode: "who_is_hiring" }, ctxOf(f));
    expect(out[0]?.name).toBe("Acme &#99999999;");
  });

  test("a malformed nested reply does not fail the thread", async () => {
    const f = hiring([
      comment(1, 'Acme | Remote<p><a href="https://acme.example">x</a>', [{ bad: 1 }]),
    ]);
    expect(await discoverHn({ mode: "who_is_hiring" }, ctxOf(f))).toHaveLength(1);
  });

  test("only http(s) urls are accepted", async () => {
    const f = hiring([
      comment(
        1,
        'A | Remote<p><a href="javascript:alert(1)">x</a> <a href="https://a.example">y</a>',
      ),
      comment(2, 'B | Remote<p><a href="mailto:x@b.example">x</a>'),
    ]);
    const out = await discoverHn({ mode: "who_is_hiring" }, ctxOf(f));
    expect(out.map((c) => c.url)).toEqual(["https://a.example"]);
    const md = "| Company | Domain |\n|---|---|\n| Bad | [x](javascript:alert(1)) |\n";
    const list = await discoverList(
      { ...listConfig, columns: { name: "Company", domain: "Domain" }, extraColumns: [] },
      ctxOf(stub({ "list.md": md })),
    );
    expect(list[0]?.url).toBeNull();
  });

  test("a hiring comment's job-board link is skipped for the company's own site", async () => {
    const f = hiring([
      comment(
        1,
        'Acme | Remote<p><a href="https://jobs.lever.co/acme">jobs</a> <a href="https://acme.example">site</a>',
      ),
      comment(2, 'Beta | Remote<p><a href="https://boards.greenhouse.io/beta">jobs</a>'),
    ]);
    const out = await discoverHn({ mode: "who_is_hiring" }, ctxOf(f));
    expect(out.map((c) => c.url)).toEqual([
      "https://acme.example",
      "https://boards.greenhouse.io/beta",
    ]);
  });

  test("a yc website without a scheme becomes an https url", async () => {
    const f = stub({
      "all.json": JSON.stringify([{ name: "Bare", slug: "bare", website: "bare.example" }]),
    });
    const out = await discoverYc({}, ctxOf(f));
    expect(out[0]?.url).toBe("https://bare.example");
  });

  test("no-remote locations are not remote", async () => {
    const f = hiring([
      comment(1, 'Acme | No remote | Berlin<p><a href="https://acme.example">x</a>'),
    ]);
    const out = await discoverHn({ mode: "who_is_hiring" }, ctxOf(f));
    expect(out[0]?.facts.extra).toBeUndefined();
    expect(out[0]?.facts.regions).toEqual(["Berlin"]);
  });

  test("a malformed top-level comment is skipped", async () => {
    const f = hiring([
      { id: 1, created_at: null, text: "Bad | Remote" },
      comment(2, 'Good | Remote<p><a href="https://good.example">x</a>'),
    ]);
    const out = await discoverHn({ mode: "who_is_hiring" }, ctxOf(f));
    expect(out.map((c) => c.name)).toEqual(["Good"]);
  });

  test("a comment without an id is skipped", async () => {
    const f = hiring([comment(undefined, 'Acme | Remote<p><a href="https://acme.example">x</a>')]);
    expect(await discoverHn({ mode: "who_is_hiring" }, ctxOf(f))).toHaveLength(0);
  });

  test("show hn names split on em dashes and pipes", async () => {
    const f = stub({
      search_by_date: JSON.stringify({
        nbPages: 1,
        hits: [
          {
            objectID: "1",
            title: "Show HN — Dash — tagline",
            url: "https://d.example",
            created_at: "2026-11-01T00:00:00.000Z",
          },
          {
            objectID: "2",
            title: "Show HN: Pipe | tagline",
            url: "https://p.example",
            created_at: "2026-11-01T00:00:00.000Z",
          },
        ],
      }),
    });
    const out = await discoverHn({ mode: "show_hn" }, ctxOf(f));
    expect(out.map((c) => c.name)).toEqual(["Dash", "Pipe"]);
  });

  test("a csv ending inside quotes fails", () => {
    expect(() => parseCsv('a,b\n"open,1\n')).toThrow("quoted field");
  });
});

describe("source_run handler", () => {
  const run = sourceRun;
  const sourceId = crypto.randomUUID();

  test("returns candidates that satisfy the job result", async () => {
    const f = stub({ "list.md": await fixture("list.md") });
    const res = await run(
      { sourceId, kind: "list", config: listConfig },
      {
        signal,
        log,
        fetch: f,
      },
    );
    expect(res.candidates).toHaveLength(2);
  });

  test("malformed source response fails the job", async () => {
    const bad = stub({ "all.json": JSON.stringify([{ website: "https://x.example" }]) });
    await expect(
      run({ sourceId, kind: "yc", config: {} }, { signal, log, fetch: bad, spacingMs: 0 }),
    ).rejects.toThrow();
    const notArray = stub({ "all.json": "{}" });
    await expect(
      run({ sourceId, kind: "yc", config: {} }, { signal, log, fetch: notArray, spacingMs: 0 }),
    ).rejects.toThrow();
    const noTable = stub({ "list.md": "# Title\n\njust text\n" });
    await expect(
      run(
        { sourceId, kind: "list", config: listConfig },
        {
          signal,
          log,
          fetch: noTable,
        },
      ),
    ).rejects.toThrow("no markdown table");
  });

  test("a non-2xx response fails the job", async () => {
    await expect(
      run({ sourceId, kind: "yc", config: {} }, { signal, log, fetch: stub({}), spacingMs: 0 }),
    ).rejects.toThrow("HTTP 404");
  });
});

const live = process.env.WILLY_LIVE_TESTS === "1";
describe("live sources (WILLY_LIVE_TESTS=1)", () => {
  const ctx = { signal, log };
  test.skipIf(!live)(
    "yc returns candidates",
    async () => {
      const out = await discoverYc({}, ctx);
      console.log(`live yc: ${out.length}`);
      expect(out.length).toBeGreaterThan(0);
    },
    60_000,
  );
  test.skipIf(!live)(
    "show hn returns candidates",
    async () => {
      const out = await discoverHn({ mode: "show_hn" }, ctx);
      console.log(`live show_hn: ${out.length}`);
      expect(out.length).toBeGreaterThan(0);
    },
    60_000,
  );
  test.skipIf(!live)(
    "who is hiring returns candidates",
    async () => {
      const out = await discoverHn({ mode: "who_is_hiring" }, ctx);
      console.log(`live who_is_hiring: ${out.length}`);
      expect(out.length).toBeGreaterThan(0);
    },
    60_000,
  );
  test.skipIf(!live)(
    "list returns candidates",
    async () => {
      const out = await discoverList(
        {
          url: "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
          format: "markdown",
          columns: {
            name: "Company",
            domain: "Domain",
            country: "Headquarters",
            tags: "Tech stack",
          },
          extraColumns: ["Work mode", "Hiring now"],
        },
        ctx,
      );
      console.log(`live list: ${out.length}`);
      expect(out.length).toBeGreaterThan(0);
    },
    60_000,
  );
});
