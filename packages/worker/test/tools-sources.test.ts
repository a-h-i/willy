import { describe, expect, test } from "bun:test";
import type { Tool } from "@willy/harness";
import { compileJsonSchema, StepResultSchema } from "@willy/shared/engine";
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
};

describe("declarations", () => {
  test("each inputSchema compiles, accepts its seeded config and refuses a wrong input", async () => {
    const tools = await willyTools({
      config: loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: "t" }),
    });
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
