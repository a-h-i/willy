import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_FILTERS, TENDER_SELECTION_DEFAULT } from "@willy/shared";
import type { Db } from "../src/db/client";
import { seedPipelines } from "../src/engine/seed";
import { PIPELINE_SEEDS } from "../src/pipelines/seeds";
import { tick } from "../src/scheduler";
import { createWorkerToken } from "../src/workers/tokens";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const START = new Date("2026-12-10T10:00:00Z");

let app: App;
let db: Db;
let worker: { token: string };

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

interface Summary {
  id: string;
  name: string;
}

const pipelines = async () => (await (await send("GET", "/pipelines")).json()) as Summary[];

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => START }));
  await seedPipelines(db, PIPELINE_SEEDS, { now: START });
  worker = await createWorkerToken(db, "w");
});

const SOURCES = [
  { name: "YC directory", tool: "source.yc", everyMinutes: 1440 },
  { name: "Show HN", tool: "source.hn", everyMinutes: 1440 },
  { name: "HN Who is hiring", tool: "source.hn", everyMinutes: 1440 },
  { name: "EuropeanRemote", tool: "source.list", everyMinutes: 10080 },
  { name: "EU GovTech catalogue", tool: "source.list", everyMinutes: 1440 },
  { name: "TED (RO, GR, IE)", tool: "source.ted", everyMinutes: 1440 },
  { name: "UK Find a Tender", tool: "source.uk_fts", everyMinutes: 1440 },
  { name: "UK Contracts Finder", tool: "source.uk_cf", everyMinutes: 1440 },
];

async function detail(name: string) {
  const found = (await pipelines()).find((p) => p.name === name);
  if (!found) throw new Error(`no pipeline ${name}`);
  const res = await send("GET", `/pipelines/${found.id}`);
  return (await res.json()) as {
    id: string;
    doc: {
      nodes: { id: string; type: string; config: Record<string, unknown> }[];
      edges: { from: { node: string }; to: { node: string } }[];
    };
  };
}

/** Clicks the pipeline and returns the call its step job carries. */
async function clickedCall(name: string, tool: string) {
  const { id } = await detail(name);
  expect((await send("POST", `/pipelines/${id}/runs`, {})).status).toBe(201);
  const api = workerApi(app, worker.token, { capabilities: [`tool:${tool}`] });
  const res = await api.claim(5);
  expect(res.status).toBe(200);
  const [job] = (await res.json()) as {
    payload: { call: { kind: string; tool: string; input: unknown } };
  }[];
  if (!job) throw new Error("no job claimed");
  return job.payload.call;
}

describe("source pipelines", () => {
  test("each scheduled source has a pipeline of its name with a cron, a click and one source node", async () => {
    const names = (await pipelines()).map((p) => p.name).sort();
    expect(names).toEqual(
      [
        "Manual",
        "Enrich and facts",
        "GitHub",
        "Posts",
        "Facts from search and pages",
        "Contacts from leaders",
        "Research refresh",
        "Refit when research is newer",
        ...SOURCES.map((s) => s.name),
      ].sort(),
    );
    for (const { name, tool, everyMinutes } of SOURCES) {
      const { doc } = await detail(name);
      expect(doc.nodes.map((n) => [n.id, n.type])).toEqual([
        ["cron", "cron"],
        ["click", "click"],
        ["source", "source"],
      ]);
      expect(doc.nodes[0]?.config).toEqual({ everyMinutes, enabled: false });
      expect(doc.nodes[2]?.config).toMatchObject({ tool, maxNew: 200 });
      expect(doc.edges.map((e) => [e.from.node, e.to.node])).toEqual([
        ["cron", "source"],
        ["click", "source"],
      ]);
    }
  });

  test("seeding again changes nothing", async () => {
    const before = await pipelines();
    await seedPipelines(db, PIPELINE_SEEDS, { now: START });
    expect(await pipelines()).toEqual(before);
  });

  test("no seeded cron fires on a tick", async () => {
    await tick(db, new Date(START.getTime() + 30 * 86_400_000));
    for (const { id } of await pipelines()) {
      const { nodes } = (await (await send("GET", `/pipelines/${id}/counts`)).json()) as {
        nodes: { counts: Record<string, number> }[];
      };
      expect(nodes.flatMap((n) => Object.values(n.counts)).every((c) => c === 0)).toBe(true);
    }
  });

  test("a click on YC directory sends its filters as the tool input", async () => {
    const call = await clickedCall("YC directory", "source.yc");
    expect(call).toMatchObject({ kind: "tool", tool: "source.yc" });
    expect(call.input).toEqual({
      filters: {
        ...DEFAULT_FILTERS,
        regionsInclude: [
          "Europe",
          "United States of America",
          "America / Canada",
          "Canada",
          "Remote",
          "Fully Remote",
          "Partly Remote",
        ],
        maxAgeDays: 730,
      },
    });
  });

  test("a click on Show HN sends its mode and default filters", async () => {
    const call = await clickedCall("Show HN", "source.hn");
    expect(call.input).toEqual({ mode: "show_hn", filters: DEFAULT_FILTERS });
  });

  test("a click on TED sends its countries and the default tender selection", async () => {
    const call = await clickedCall("TED (RO, GR, IE)", "source.ted");
    expect(call.input).toEqual({ ...TENDER_SELECTION_DEFAULT, countries: ["RO", "GR", "IE"] });
  });

  test("a click on EuropeanRemote sends its list config", async () => {
    const call = await clickedCall("EuropeanRemote", "source.list");
    expect(call.input).toEqual({
      url: "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
      format: "markdown",
      columns: {
        name: "Company",
        domain: "Company",
        country: "Headquarters",
        tags: "Tech stack",
      },
      extraColumns: ["Domain", "Work mode", "Hiring now"],
      resolver: "europeanremote",
      filters: DEFAULT_FILTERS,
    });
  });
});
