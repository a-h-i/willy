import { describe, expect, jest, test } from "bun:test";
import { QuotaExhausted, type Tool } from "@willy/harness";
import { TENDER_SELECTION_DEFAULT } from "@willy/shared";
import { compileJsonSchema, StepResultSchema, toolCapability } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { willyTools } from "../src/plugins";

const dir = `${import.meta.dir}/fixtures/sources`;
const fixture = (name: string) => Bun.file(`${dir}/${name}`).text();
const signal = new AbortController().signal;
const NOW = new Date("2026-12-01T00:00:00.000Z");
const SEEN = NOW.toISOString();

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

async function toolWith(name: string, fetchImpl: typeof fetch): Promise<Tool> {
  const tools = await willyTools({
    config: loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: "t" }),
    fetch: fetchImpl,
    spacingMs: 0,
    now: () => NOW,
  });
  const tool = tools.find((t) => t.declaration.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
}

const logs: string[] = [];
const ctx = { signal, log: (msg: string) => void logs.push(msg) };

async function runTool(name: string, fetchImpl: typeof fetch, input: Record<string, unknown>) {
  const tool = await toolWith(name, fetchImpl);
  const result = await tool.run(input as never, ctx);
  return StepResultSchema.parse(result);
}

describe("source.yc", () => {
  test("a company becomes an entity with a finding per fact citing its YC page", async () => {
    const out = await runTool("source.yc", stub({ "all.json": await fixture("yc-all.json") }), {});
    expect(out.findings).toEqual([]);
    expect(out.entities?.map((e) => [e.domain, e.name])).toEqual([
      ["alpha-labs.example", "Alpha Labs"],
      ["beta-works.example", "Beta Works"],
    ]);
    const alpha = out.entities?.[0];
    const source = { url: "https://www.ycombinator.com/companies/alpha-labs" };
    expect(alpha?.findings).toEqual([
      { kind: "source.yc.team_size", value: 12, source, seenAt: SEEN },
      { kind: "source.yc.regions", value: ["Europe", "Remote"], source, seenAt: SEEN },
      { kind: "source.yc.posted_at", value: "2024-01-01T00:00:00.000Z", source, seenAt: SEEN },
      { kind: "source.yc.batch", value: "Winter 2024", source, seenAt: SEEN },
      { kind: "source.yc.status", value: "active", source, seenAt: SEEN },
      { kind: "source.yc.is_hiring", value: true, source, seenAt: SEEN },
      { kind: "source.yc.tags", value: ["B2B", "Security"], source, seenAt: SEEN },
    ]);
  });
});

const yc = (over: Record<string, unknown>) => ({
  name: "Co",
  slug: "co",
  website: "https://co.example",
  batch: "Winter 2024",
  team_size: 5,
  regions: [],
  isHiring: false,
  status: "Active",
  tags: [],
  url: "https://www.ycombinator.com/companies/co",
  ...over,
});
const ycStub = (records: unknown[]) => stub({ "all.json": JSON.stringify(records) });

const noFilters = {
  maxTeamSize: null,
  regionsInclude: [],
  regionsExclude: [],
  maxAgeDays: null,
  excludeStatuses: [],
};

describe("source adapter", () => {
  test("an entity's domain is the registrable domain; shared hosts and non-company sites are dropped", async () => {
    const out = await runTool(
      "source.yc",
      ycStub([
        yc({ name: "Sub", website: "https://app.shop.co.uk/start" }),
        yc({ name: "Shared", website: "https://acme.force.com" }),
        yc({ name: "Social", website: "https://github.com/acme" }),
      ]),
      {},
    );
    expect(out.entities?.map((e) => e.domain)).toEqual(["shop.co.uk"]);
  });

  test("a company listed twice yields one entity, the first", async () => {
    logs.length = 0;
    const out = await runTool(
      "source.yc",
      ycStub([
        yc({ name: "First", website: "https://www.dup.example" }),
        yc({ name: "Second", website: "https://shop.dup.example/x" }),
      ]),
      {},
    );
    expect(out.entities?.map((e) => e.name)).toEqual(["First"]);
    expect(logs.at(-1)).toContain("1 duplicates");
  });

  test("filters drop a candidate whose facts fail them", async () => {
    const out = await runTool("source.yc", stub({ "all.json": await fixture("yc-all.json") }), {
      filters: { ...noFilters, maxTeamSize: 10 },
    });
    expect(out.entities?.map((e) => e.name)).toEqual(["Beta Works"]);
    const regions = await runTool("source.yc", stub({ "all.json": await fixture("yc-all.json") }), {
      filters: { ...noFilters, regionsInclude: ["Asia"] },
    });
    expect(regions.entities?.map((e) => e.name)).toEqual(["Beta Works"]);
  });

  test("a result is cut to the 1000 newest entities and logs the cut", async () => {
    logs.length = 0;
    const old = Array.from({ length: 5 }, (_, i) =>
      yc({ name: `Old ${i}`, website: `https://old${i}.example`, batch: "Winter 2020" }),
    );
    const recent = Array.from({ length: 1000 }, (_, i) =>
      yc({ name: `New ${i}`, website: `https://new${i}.example`, batch: "Summer 2025" }),
    );
    const out = await runTool("source.yc", ycStub([...old, ...recent]), {});
    expect(out.entities).toHaveLength(1000);
    expect(out.entities?.some((e) => e.name?.startsWith("Old"))).toBe(false);
    expect(logs).toContain("yc: cut 5 entities beyond the newest 1000");
  });

  test("an entity with a NUL in its name is dropped, the rest of the result still parses", async () => {
    logs.length = 0;
    const out = await runTool(
      "source.yc",
      ycStub([
        yc({ name: "Bad\u0000", website: "https://bad.example" }),
        yc({ name: "Good", website: "https://good.example" }),
      ]),
      {},
    );
    expect(out.entities?.map((e) => e.name)).toEqual(["Good"]);
    expect(logs.at(-1)).toContain("1 refused entities");
  });

  test("a finding with a NUL in its value is dropped, the entity and its other findings stay", async () => {
    logs.length = 0;
    const out = await runTool("source.yc", ycStub([yc({ tags: ["ok", "x\u0000"] })]), {});
    const kinds = out.entities?.[0]?.findings.map((f) => f.kind);
    expect(kinds).toContain("source.yc.team_size");
    expect(kinds).not.toContain("source.yc.tags");
    expect(logs.at(-1)).toContain("1 refused findings");
  });

  test("a whitespace-only name becomes no name", async () => {
    const out = await runTool("source.yc", ycStub([yc({ name: "   " })]), {});
    expect(out.entities?.[0]?.name).toBeUndefined();
  });

  test("the cut keeps the newest entities and drops the undated ones first", async () => {
    const dated = Array.from({ length: 999 }, (_, i) =>
      yc({ name: `Dated ${i}`, website: `https://dated${i}.example`, batch: "Summer 2025" }),
    );
    const old = yc({ name: "Old", website: "https://old.example", batch: "Winter 2020" });
    const undated = yc({ name: "Undated", website: "https://undated.example", batch: "" });
    const out = await runTool("source.yc", ycStub([undated, old, ...dated]), {});
    const names = out.entities?.map((e) => e.name) ?? [];
    expect(names).toHaveLength(1000);
    expect(names).toContain("Old");
    expect(names).not.toContain("Undated");
  });

  test("a finding whose source URL is not http(s) is dropped, the entity stays", async () => {
    const out = await runTool("source.yc", ycStub([yc({ url: "ftp://nope.example/x" })]), {});
    expect(out.entities).toEqual([
      { type: "company", domain: "co.example", name: "Co", findings: [] },
    ]);
  });
});

describe("source.hn", () => {
  test("show_hn posts become entities with a post date", async () => {
    const out = await runTool(
      "source.hn",
      stub({ search_by_date: await fixture("hn-show.json") }),
      {
        mode: "show_hn",
      },
    );
    expect(out.entities?.map((e) => [e.domain, e.name])).toEqual([
      ["gadget-forge.example", "Gadget Forge"],
      ["example-foo.test", "Foo"],
    ]);
    expect(out.entities?.[0]?.findings).toEqual([
      {
        kind: "source.hn.posted_at",
        value: "2026-11-28T10:00:00.000Z",
        source: { url: "https://news.ycombinator.com/item?id=1001" },
        seenAt: SEEN,
      },
    ]);
  });

  test("who_is_hiring comments carry regions and the remote flag", async () => {
    const out = await runTool(
      "source.hn",
      stub({
        "tags=story,author_whoishiring": await fixture("hn-hiring-thread.json"),
        "items/2001": await fixture("hn-hiring-comments.json"),
      }),
      { mode: "who_is_hiring" },
    );
    const acme = out.entities?.find((e) => e.name === "Acme Widgets");
    expect(acme?.domain).toBe("acme-widgets.example");
    expect(acme?.findings.map((f) => [f.kind, f.value])).toEqual([
      ["source.hn.regions", ["London, UK", "REMOTE"]],
      ["source.hn.posted_at", "2026-11-01T16:00:00.000Z"],
      ["source.hn.extra", { remote: "true" }],
    ]);
  });

  test("maxAgeDays drops posts older than the window", async () => {
    const out = await runTool(
      "source.hn",
      stub({ search_by_date: await fixture("hn-show.json") }),
      {
        mode: "show_hn",
        filters: { ...noFilters, maxAgeDays: 2 },
      },
    );
    expect(out.entities?.map((e) => e.name)).toEqual(["Foo"]);
  });
});

describe("source.list", () => {
  const config = {
    format: "markdown",
    url: "https://lists.example/list.md",
    columns: { name: "company", domain: "Domain", country: "Headquarters", tags: "Tech stack" },
    extraColumns: ["Work mode"],
  };

  test("rows become entities citing the list URL", async () => {
    const out = await runTool("source.list", stub({ "list.md": await fixture("list.md") }), config);
    expect(out.entities?.map((e) => [e.domain, e.name])).toEqual([
      ["orbit-test.example", "Orbit Test"],
      ["example-plain.test", "Plain Co"],
    ]);
    const source = { url: "https://lists.example/list.md" };
    expect(out.entities?.[0]?.findings).toEqual([
      { kind: "source.list.country", value: "Portugal", source, seenAt: SEEN },
      { kind: "source.list.tags", value: ["Go", "Rust"], source, seenAt: SEEN },
      { kind: "source.list.extra", value: { "Work mode": "Remote" }, source, seenAt: SEEN },
    ]);
  });

  test("the europeanremote resolver turns team links into company sites and drops rows without one", async () => {
    const md = [
      "| Company | Domain | Headquarters |",
      "| --- | --- | --- |",
      "| [Acme Co](https://europeanremote.com/teams/acme) | SaaS | Spain |",
      "| [No Link](https://europeanremote.com/teams/nolink) | SaaS | France |",
    ].join("\n");
    const page = (body: string) => `<html><body>${body}</body></html>`;
    const out = await runTool(
      "source.list",
      stub({
        "er.md": md,
        "/teams/acme/": page('<a href="https://acme.example"> Website </a>'),
        "/teams/nolink/": page('<a href="https://blog.example">Blog</a>'),
      }),
      {
        format: "markdown",
        url: "https://lists.example/er.md",
        columns: { name: "Company", domain: "Company", country: "Headquarters" },
        resolver: "europeanremote",
      },
    );
    expect(out.entities?.map((e) => [e.domain, e.name])).toEqual([["acme.example", "Acme Co"]]);
  });

  test("the filters input drops a row by status", async () => {
    const csv = "Name,Website,Status\nAlive,alive.example,Active\nGone,gone.example,Acquired\n";
    const out = await runTool("source.list", stub({ "s.csv": csv }), {
      format: "csv",
      url: "https://lists.example/s.csv",
      columns: { name: "Name", domain: "Website", status: "Status" },
      filters: { ...noFilters, excludeStatuses: ["acquired"] },
    });
    expect(out.entities?.map((e) => e.name)).toEqual(["Alive"]);
  });
});

type Notice = Record<string, unknown>;
const notices = async (name: string): Promise<Notice[]> =>
  ((await Bun.file(`${dir}/${name}`).json()) as { notices: Notice[] }).notices;

/** A TED search stub answering each query with the notices of the queried buyer country. */
function tedStub(all: Notice[], queries: string[] = []): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { query: string; page: number };
    queries.push(body.query);
    const country = /buyer-country IN \((\w{3})\)/.exec(body.query)?.[1];
    const rows = all.filter((n) => (n["buyer-country"] as string[]).includes(country ?? ""));
    return Response.json({
      notices: body.page === 1 ? rows : [],
      totalNoticeCount: rows.length,
      timedOut: false,
    });
  }) as unknown as typeof fetch;
}

const selection = TENDER_SELECTION_DEFAULT;

describe("source.ted", () => {
  test("a party becomes an entity with its notices as one tender.notices finding", async () => {
    const out = await runTool("source.ted", tedStub(await notices("ted-award.json")), {
      ...selection,
      countries: ["RO", "GR", "IE"],
    });
    expect(out.findings).toEqual([]);
    const byDomain = new Map(out.entities?.map((e) => [e.domain, e]));
    expect([...byDomain.keys()].sort()).toEqual([
      "asseco-see.ro",
      "cfrcalatori.ro",
      "housing.gov.ie",
      "waystone.com",
    ]);
    const buyer = byDomain.get("cfrcalatori.ro");
    expect(buyer?.name).toBe('SNTFC "CFR CALATORI" S.A.');
    const url = "https://ted.europa.eu/en/notice/-/detail/823943-2026";
    expect(buyer?.findings.map((f) => f.kind)).toEqual(["source.ted.country", "tender.notices"]);
    const notices_ = buyer?.findings.find((f) => f.kind === "tender.notices");
    expect(notices_?.source).toEqual({ url });
    expect(notices_?.value).toMatchObject({
      items: [{ source: "ted", noticeId: "823943-2026", role: "buyer", url }],
    });
  });

  test("sinceDays sets the publication window of the request", async () => {
    const queries: string[] = [];
    await runTool("source.ted", tedStub([], queries), {
      ...selection,
      countries: ["RO"],
      sinceDays: 10,
    });
    expect(queries[0]).toContain("publication-date >= 20261121");
    queries.length = 0;
    await runTool("source.ted", tedStub([], queries), { ...selection, countries: ["RO"] });
    expect(queries[0]).toContain("publication-date >= 20261101");
  });
});

const TENDER_DEFAULTS = TENDER_SELECTION_DEFAULT;

/** A fetch answering each request in turn. */
function sequence(steps: Response[], urls: string[] = []): typeof fetch {
  let i = 0;
  return (async (input: string | URL | Request) => {
    urls.push(String(input));
    const step = steps[i++];
    if (!step) throw new Error(`unexpected request ${i}`);
    return step;
  }) as unknown as typeof fetch;
}
const releasePage = async (name: string) =>
  Response.json({
    releases: ((await Bun.file(`${dir}/${name}`).json()) as { releases: unknown[] }).releases,
    links: {},
  });

describe("source.uk_fts and source.uk_cf", () => {
  test("source.uk_fts maps parties to entities with one tender.notices finding, 7 days back by default", async () => {
    const urls: string[] = [];
    const out = await runTool(
      "source.uk_fts",
      sequence([await releasePage("fts-award.json")], urls),
      selection,
    );
    expect(urls[0]).toContain("updatedFrom=2026-11-24T00:00:00");
    const shu = out.entities?.find((e) => e.domain === "shu.ac.uk");
    expect(shu?.name).toBe("Sheffield Hallam University");
    expect(shu?.findings.map((f) => f.kind)).toEqual(["source.uk_fts.country", "tender.notices"]);
    expect(shu?.findings[1]?.source.url).toStartWith(
      "https://www.find-tender.service.gov.uk/Notice/",
    );
    expect(out.entities).toHaveLength(4);
  });

  test("source.uk_cf maps parties to entities, sinceDays moving the window", async () => {
    const urls: string[] = [];
    const out = await runTool(
      "source.uk_cf",
      sequence([await releasePage("cf-tender.json")], urls),
      { ...selection, cpv: ["77314000", "60000000"], sinceDays: 2 },
    );
    expect(urls[0]).toContain("publishedFrom=2026-11-29T00:00:00");
    expect(out.entities?.map((e) => e.domain)).toEqual(["eastsussex.gov.uk"]);
    expect(out.entities?.[0]?.findings.at(-1)).toMatchObject({
      kind: "tender.notices",
      source: {
        url: "https://www.contractsfinder.service.gov.uk/Notice/0770345d-be99-427a-b55a-3865bf1c6d8a",
      },
    });
  });

  test("a repeated 429 surfaces as QuotaExhausted for the tool", async () => {
    const limited = () => new Response("", { status: 429, headers: { "Retry-After": "0" } });
    const tool = await toolWith("source.uk_fts", sequence([limited(), limited()]));
    const err = await tool.run(selection as never, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe(toolCapability("source.uk_fts"));
  });

  test("a 429 asking for a long wait surfaces as QuotaExhausted retrying at that time", async () => {
    const before = Date.now();
    const limited = new Response("", { status: 429, headers: { "Retry-After": "600" } });
    const tool = await toolWith("source.uk_fts", sequence([limited]));
    const err = (await tool
      .run(selection as never, ctx)
      .catch((e: unknown) => e)) as QuotaExhausted;
    expect(err).toBeInstanceOf(QuotaExhausted);
    const at = err.opts.retryAfter?.getTime() ?? 0;
    expect(at).toBeGreaterThanOrEqual(before + 600_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 600_000);
  });

  test("a 429 with an HTTP-date Retry-After retries at that date", async () => {
    const date = new Date(Date.now() + 3_600_000);
    const limited = new Response("", {
      status: 429,
      headers: { "Retry-After": date.toUTCString() },
    });
    const tool = await toolWith("source.uk_fts", sequence([limited]));
    const err = (await tool
      .run(selection as never, ctx)
      .catch((e: unknown) => e)) as QuotaExhausted;
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.opts.retryAfter?.toUTCString()).toBe(date.toUTCString());
  });

  test("a repeated Contracts Finder 403 surfaces as QuotaExhausted for source.uk_cf", async () => {
    jest.useFakeTimers();
    try {
      const blocked = () => new Response("", { status: 403 });
      const tool = await toolWith("source.uk_cf", sequence([blocked(), blocked()]));
      const run = tool.run(selection as never, ctx).catch((e: unknown) => e);
      for (let t = 0; t < 305; t++) {
        for (let i = 0; i < 5; i++) await new Promise<void>((done) => setImmediate(done));
        jest.advanceTimersByTime(1000);
      }
      const err = (await run) as QuotaExhausted;
      expect(err).toBeInstanceOf(QuotaExhausted);
      expect(err.capability).toBe(toolCapability("source.uk_cf"));
    } finally {
      jest.useRealTimers();
    }
  });

  test("a 429 then a 503 is a plain failure, not a quota", async () => {
    const first = new Response("", { status: 429, headers: { "Retry-After": "0" } });
    const second = new Response("", { status: 503, headers: { "Retry-After": "0" } });
    const tool = await toolWith("source.uk_fts", sequence([first, second]));
    const err = await tool.run(selection as never, ctx).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(QuotaExhausted);
    expect(String(err)).toContain("503");
  });

  test("a 503 then a 429 is a quota", async () => {
    const first = new Response("", { status: 503, headers: { "Retry-After": "0" } });
    const second = new Response("", { status: 429, headers: { "Retry-After": "0" } });
    const tool = await toolWith("source.uk_fts", sequence([first, second]));
    expect(await tool.run(selection as never, ctx).catch((e: unknown) => e)).toBeInstanceOf(
      QuotaExhausted,
    );
  });
});

/** The seeded source configs, as the pipelines will pass them. */
const SEEDED: Record<string, Record<string, unknown>> = {
  "source.yc": {},
  "source.hn": { mode: "who_is_hiring" },
  "source.list": {
    url: "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
    format: "markdown",
    columns: { name: "Company", domain: "Company", country: "Headquarters", tags: "Tech stack" },
    extraColumns: ["Domain", "Work mode", "Hiring now"],
    resolver: "europeanremote",
  },
  "source.ted": { ...TENDER_DEFAULTS, countries: ["RO", "GR", "IE"] },
  "source.uk_fts": TENDER_DEFAULTS,
  "source.uk_cf": TENDER_DEFAULTS,
};

describe("declarations", () => {
  test("each inputSchema compiles, accepts its seeded config and refuses a wrong input", async () => {
    const tools = (
      await willyTools({
        config: loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: "t" }),
      })
    ).filter((t) => t.declaration.name.startsWith("source."));
    expect(tools.map((t) => t.declaration.name).sort()).toEqual(Object.keys(SEEDED).sort());
    for (const { declaration } of tools) {
      const compiled = compileJsonSchema(declaration.inputSchema);
      if (!compiled.ok) throw new Error(`${declaration.name}: ${compiled.error}`);
      expect(compiled.schema.safeParse(SEEDED[declaration.name]).success).toBe(true);
      expect(compiled.schema.safeParse({ filters: "everything" }).success).toBe(false);
      expect(declaration).toMatchObject({ version: "1", sideEffect: false, lane: "deterministic" });
    }
  });
});
