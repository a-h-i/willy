import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, runs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

interface Claimed {
  id: string;
  payload: { nodeId: string; call: { kind: string; tool: string; input: unknown } };
  leaseToken: string;
}

let app: App;
let db: Db;
let userId: string;
let api: ReturnType<typeof workerApi>;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const issuePaths = async (res: Response) => {
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string; issues: { path: (string | number)[] }[] };
  expect(body.error).toBe("invalid_request");
  return body.issues.map((i) => i.path.join("."));
};

async function create(doc: unknown, name = "Test"): Promise<string> {
  const res = await send("POST", "/pipelines", { name, doc });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const click = { id: "click", type: "click", config: {} };
const toolNode = (id: string, tool: string, input: Record<string, string>) => ({
  id,
  type: "tool",
  config: { tool, input },
});
const sourceNode = (id: string, input: Record<string, string>, maxNew?: number) => ({
  id,
  type: "source",
  config: { tool: "finder", input, ...(maxNew === undefined ? {} : { maxNew }) },
});

async function start(pipelineId: string, entity: EntityRef | null): Promise<string> {
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity, trigger: { kind: "click", userId } }),
  );
  if (!("runId" in started)) throw new Error(`not started: ${started.skipped}`);
  return started.runId;
}

async function claimNext(): Promise<Claimed> {
  const res = await api.claim(5);
  expect(res.status).toBe(200);
  const [job] = (await res.json()) as Claimed[];
  if (!job) throw new Error("no job claimed");
  return job;
}

async function runOf(runId: string) {
  const [run] = await db
    .select({ state: runs.state, reason: runs.reason })
    .from(runs)
    .where(eq(runs.id, runId));
  return run;
}

const domains = async (wanted: string[]) =>
  (
    await db
      .select({ domain: companies.domain })
      .from(companies)
      .where(inArray(companies.domain, wanted))
      .orderBy(companies.domain)
  ).map((c) => c.domain);

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  const { token } = await createWorkerToken(db, "w");
  api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:mapper", "tool:finder"] });
});

describe("the tool node", () => {
  test("its job carries the input mapped from the entity, the view, literals and upstream results", async () => {
    const company = await insertCompany(db, "acme.example");
    await db.update(companies).set({ name: "Acme" }).where(eq(companies.id, company.id));
    const pipelineId = await create({
      nodes: [
        click,
        stepNode("a", "alpha"),
        toolNode("t", "mapper", {
          domain: "entity.domain",
          name: "entity.name",
          size: 'view["company.employees"]',
          countries: '["RO", "GR"]',
          keywords: '{"en": ["software"], "ro": ["programe"]}',
          upstream: "int(results.a.findings[0].value) + 1",
          sinceDays: "30",
          limit: "5u",
          via: "trigger.kind",
        }),
      ],
      edges: [edge("click", "a"), edge("a", "t")],
    });
    const runId = await start(pipelineId, company);
    const a = await claimNext();
    expect(
      (await api.complete(a.id, a.leaseToken, findingResult("company.employees", 42))).status,
    ).toBe(204);
    expect(await runOf(runId)).toEqual({ state: "running", reason: null });

    const t = await claimNext();
    expect(t.payload).toMatchObject({ nodeId: "t", call: { kind: "tool", tool: "mapper" } });
    expect(t.payload.call.input).toEqual({
      domain: "acme.example",
      name: "Acme",
      size: 42,
      countries: ["RO", "GR"],
      keywords: { en: ["software"], ro: ["programe"] },
      upstream: 43,
      sinceDays: 30,
      limit: 5,
      via: "click",
    });
  });

  test("a bad expression, a bad tool name and too long a field name are refused on save under their fields", async () => {
    const save = (config: unknown) =>
      send("POST", "/pipelines", {
        name: "x",
        doc: { nodes: [{ id: "t", type: "tool", config }], edges: [] },
      });
    expect(
      await issuePaths(
        await save({ tool: "mapper", input: { ok: "entity.domain", bad: "entity.domain +" } }),
      ),
    ).toEqual(["doc.nodes.0.config.input.bad"]);
    expect(
      await issuePaths(await save({ tool: "mapper", input: { unknown: "company.domain" } })),
    ).toEqual(["doc.nodes.0.config.input.unknown"]);
    expect(
      await issuePaths(
        await save({ tool: "mapper", input: { regex: 'entity.domain.matches("^a+$")' } }),
      ),
    ).toEqual(["doc.nodes.0.config.input.regex"]);
    expect(
      await issuePaths(
        await save({
          tool: "mapper",
          input: { nested: "[1].map(a, [2].map(b, b))", single: "[1].map(a, a)" },
        }),
      ),
    ).toEqual(["doc.nodes.0.config.input.nested"]);
    expect(await issuePaths(await save({ tool: "Not A Tool", input: {} }))).toEqual([
      "doc.nodes.0.config.tool",
    ]);
    expect(
      await issuePaths(await save({ tool: "mapper", input: { ["f".repeat(65)]: "1" } })),
    ).toEqual([`doc.nodes.0.config.input.${"f".repeat(65)}`]);
    const tooMany = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`f${i}`, "1"]));
    expect(await issuePaths(await save({ tool: "mapper", input: tooMany }))).toEqual([
      "doc.nodes.0.config.input",
    ]);
  });

  test("an expression that fails at run time stops the run with a reason naming its field", async () => {
    const company = await insertCompany(db);
    const pipelineId = await create({
      nodes: [click, toolNode("t", "mapper", { ok: "1", missing: 'view["company.nope"]' })],
      edges: [edge("click", "t")],
    });
    const runId = await start(pipelineId, company);
    const run = await runOf(runId);
    expect(run?.state).toBe("stopped");
    expect(run?.reason).toStartWith("t: input.missing: ");
    expect(run?.reason).not.toContain("\n");
  });

  test("a value that is not JSON stops the run", async () => {
    const company = await insertCompany(db);
    const pipelineId = await create({
      nodes: [click, toolNode("t", "mapper", { at: 'timestamp("2026-01-01T00:00:00Z")' })],
      edges: [edge("click", "t")],
    });
    const run = await runOf(await start(pipelineId, company));
    expect(run?.state).toBe("stopped");
    expect(run?.reason).toStartWith("t: input.at: ");
  });

  test("entities from a tool node are an invalid result and store nothing", async () => {
    const pipelineId = await create({
      nodes: [click, toolNode("t", "mapper", {})],
      edges: [edge("click", "t")],
    });
    await start(pipelineId, null);
    const t = await claimNext();
    const res = await api.complete(t.id, t.leaseToken, {
      findings: [],
      entities: [{ type: "company", domain: "alpha.example", findings: [] }],
    });
    expect(res.status).toBe(422);
    expect(await domains(["alpha.example"])).toEqual([]);
  });
});

describe("the source node", () => {
  const entity = (domain: string) => ({
    type: "company",
    domain,
    findings: [
      {
        kind: "source.test",
        value: true,
        source: { url: `https://${domain}` },
        seenAt: "2026-12-01T00:00:00Z",
      },
    ],
  });

  test("in a run without an entity, its entities become companies up to maxNew and each starts a subscriber's run", async () => {
    const source = await create(
      {
        nodes: [click, sourceNode("s", { limit: "3", hasEntity: "entity != null" }, 2)],
        edges: [edge("click", "s")],
      },
      "Finder",
    );
    const subscriber = await create(
      {
        nodes: [
          {
            id: "sub",
            type: "subscribe",
            config: { outputs: [{ pipelineId: source, nodeId: "s" }] },
          },
          stepNode("b", "alpha"),
        ],
        edges: [edge("sub", "b")],
      },
      "Enrich",
    );
    const runId = await start(source, null);
    const s = await claimNext();
    expect(s.payload.call).toEqual({
      kind: "tool",
      tool: "finder",
      input: { limit: 3, hasEntity: false },
    });

    const res = await api.complete(s.id, s.leaseToken, {
      findings: [],
      entities: [entity("zeta.example"), entity("beta.example"), entity("alpha.example")],
    });
    expect(res.status).toBe(204);
    expect(await runOf(runId)).toEqual({ state: "done", reason: null });
    const created = ["alpha.example", "beta.example"];
    expect(await domains([...created, "zeta.example"])).toEqual(created);
    for (const domain of created) {
      const [row] = await db.select().from(companies).where(eq(companies.domain, domain));
      const timeline = (await (await send("GET", `/entities/company/${row?.id}/runs`)).json()) as {
        pipelineId: string;
      }[];
      expect(timeline.filter((r) => r.pipelineId === subscriber)).toHaveLength(1);
    }
  });

  test("maxNew defaults to 200 and is bounded on save", async () => {
    const save = (maxNew?: number) =>
      send("POST", "/pipelines", {
        name: "x",
        doc: { nodes: [sourceNode("s", {}, maxNew)], edges: [] },
      });
    expect((await save()).status).toBe(201);
    expect(await issuePaths(await save(1001))).toEqual(["doc.nodes.0.config.maxNew"]);
    expect(await issuePaths(await save(0))).toEqual(["doc.nodes.0.config.maxNew"]);
  });

  test("top-level findings from a source node are an invalid result and store nothing", async () => {
    const pipelineId = await create({
      nodes: [click, sourceNode("s", {})],
      edges: [edge("click", "s")],
    });
    await start(pipelineId, null);
    const s = await claimNext();
    const res = await api.complete(s.id, s.leaseToken, {
      ...findingResult("company.name", "Acme"),
      entities: [entity("alpha.example")],
    });
    expect(res.status).toBe(422);
    expect(await domains(["alpha.example"])).toEqual([]);
  });
});
