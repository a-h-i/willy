import { beforeEach, describe, expect, test } from "bun:test";
import type { JsonValue } from "@willy/shared/engine";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../src/db/client";
import { companies, evidence, runs } from "../src/db/schema";
import { registerNodeType, startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, stepNode } from "./engine-fixtures";
import { heldTransaction, lockWaits, testApp, workerApi } from "./helpers";

registerNodeType(
  {
    type: "test.source",
    label: "Test source",
    configSchema: z.object({ maxNew: z.number().int() }),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "step",
  },
  async () => ({ kind: "tool", tool: "finder", input: {} }),
  { emits: true, source: { maxNew: (config) => config.maxNew } },
);

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let manual: string;
let subscriber: string;
let api: ReturnType<typeof workerApi>;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function create(doc: unknown, name: string): Promise<string> {
  const res = await send("POST", "/pipelines", { name, doc });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const click = { id: "click", type: "click", config: {} };
const subscribeTo = (pipelineId: string, nodeId: string) => ({
  nodes: [
    { id: "sub", type: "subscribe", config: { outputs: [{ pipelineId, nodeId }] } },
    stepNode("b", "beta"),
  ],
  edges: [edge("sub", "b")],
});

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  manual = await create(
    { nodes: [click, { id: "m", type: "manual", config: {} }], edges: [edge("click", "m")] },
    "Manual",
  );
  subscriber = await create(subscribeTo(manual, "m"), "Enrich");
  const { token } = await createWorkerToken(db, "w");
  api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta", "tool:finder"] });
});

const add = (input: JsonValue, by = userId, pipelineId = manual) =>
  db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: null, trigger: { kind: "click", userId: by, input } }),
  );

async function companyId(domain: string): Promise<string | undefined> {
  const [row] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.domain, domain));
  return row?.id;
}

async function idOf(domain: string): Promise<string> {
  const id = await companyId(domain);
  if (!id) throw new Error(`no company ${domain}`);
  return id;
}

const viewOf = async (id: string) =>
  (await (await send("GET", `/entities/company/${id}/view`)).json()) as {
    findings: Record<string, { value: unknown; source: { url: string }; seenAt: string }>;
  };

const runsOf = async (id: string, pipelineId: string) => {
  const res = await send("GET", `/entities/company/${id}/runs`);
  const timeline = (await res.json()) as { pipelineId: string }[];
  return timeline.filter((r) => r.pipelineId === pipelineId);
};

const manualFindings = (id: string) =>
  db
    .select({ value: evidence.value })
    .from(evidence)
    .where(and(eq(evidence.entityId, id), eq(evidence.kind, "source.manual")));

async function stateOf(runId: string) {
  const [run] = await db
    .select({ state: runs.state, reason: runs.reason })
    .from(runs)
    .where(eq(runs.id, runId));
  return run;
}

async function addedRun(input: JsonValue, by = userId): Promise<string> {
  const started = await add(input, by);
  if (!("runId" in started)) throw new Error(`not started: ${started.skipped}`);
  return started.runId;
}

describe("the manual node and admission", () => {
  test("each new company gets its lead, its name, its source.manual finding and a subscriber's run", async () => {
    const runId = await addedRun({
      rows: [{ domain: "new-one.example", name: "New One" }, { domain: "new-two.example" }],
    });
    expect(await stateOf(runId)).toEqual({ state: "done", reason: null });

    for (const [domain, name] of [
      ["new-one.example", "New One"],
      ["new-two.example", "new-two.example"],
    ] as const) {
      const id = await idOf(domain);
      const lead = await send("GET", `/leads/${id}`);
      expect(lead.status).toBe(200);
      expect(await lead.json()).toMatchObject({ status: "new", company: { domain, name } });
      expect((await viewOf(id)).findings["source.manual"]).toMatchObject({
        value: { addedBy: userId },
        source: { url: `https://${domain}` },
      });
      expect(await runsOf(id, subscriber)).toHaveLength(1);
    }
  });

  test("a known company gets no second company, no manual finding and no subscriber run", async () => {
    const known = await insertCompany(db, "known.example");
    await addedRun({ rows: [{ domain: "known.example" }] });

    expect(
      await db.select().from(companies).where(eq(companies.domain, "known.example")),
    ).toHaveLength(1);
    expect(await manualFindings(known.id)).toEqual([]);
    expect(await runsOf(known.id, subscriber)).toEqual([]);
  });

  test("the manual finding is seen at the run's time", async () => {
    const at = new Date("2026-12-10T10:00:00.000Z");
    await db.transaction((tx) =>
      startRun(
        tx,
        {
          pipelineId: manual,
          entity: null,
          trigger: { kind: "click", userId, input: { rows: [{ domain: "timed.example" }] } },
        },
        { now: at },
      ),
    );
    const finding = (await viewOf(await idOf("timed.example"))).findings["source.manual"];
    expect(finding).toMatchObject({ seenAt: at.toISOString() });
  });

  test("a blocklisted domain is not created", async () => {
    const put = await send("PUT", "/settings/blocklist", { domains: ["blocked.example"] });
    expect(put.status).toBe(200);
    await addedRun({ rows: [{ domain: "blocked.example" }, { domain: "fine.example" }] });

    expect(await companyId("blocked.example")).toBeUndefined();
    expect(await companyId("fine.example")).toBeDefined();
  });

  test("malformed input stops the run with the reason", async () => {
    const runId = await addedRun({ rows: [] });
    const run = await stateOf(runId);
    expect(run?.state).toBe("stopped");
    expect(run?.reason).toStartWith("m: rows");
  });
});

describe("entities from steps", () => {
  async function claimed(doc: unknown) {
    const pipelineId = await create(doc, "Finder");
    const started = await add(null, userId, pipelineId);
    if (!("runId" in started)) throw new Error("not started");
    const res = await api.claim(5);
    const [job] = (await res.json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    return job;
  }

  async function completeWith(doc: unknown, result: unknown) {
    const job = await claimed(doc);
    return api.complete(job.id, job.leaseToken, result);
  }

  const entity = (domain: string) => ({ type: "company", domain, findings: [] });
  const sourceDoc = {
    nodes: [click, { id: "s", type: "test.source", config: { maxNew: 1 } }],
    edges: [edge("click", "s")],
  };

  test("a source creates up to its maxNew new companies, in domain order", async () => {
    const res = await completeWith(sourceDoc, {
      findings: [],
      entities: [entity("zeta.example"), entity("alpha.example")],
    });
    expect(res.status).toBe(204);
    const found = await db
      .select({ domain: companies.domain })
      .from(companies)
      .where(inArray(companies.domain, ["alpha.example", "zeta.example"]));
    expect(found).toEqual([{ domain: "alpha.example" }]);
  });

  test("a new domain another transaction inserts meanwhile is treated as known and gets the findings", async () => {
    const job = await claimed(sourceDoc);
    const held = await heldTransaction(db, (tx) =>
      tx.insert(companies).values({ domain: "alpha.example", name: "Alpha" }),
    );
    const completing = api.complete(job.id, job.leaseToken, {
      findings: [],
      entities: [
        {
          type: "company",
          domain: "alpha.example",
          findings: [
            {
              kind: "source.test",
              value: "seen",
              source: { url: "https://alpha.example/" },
              seenAt: "2026-12-01T00:00:00Z",
            },
          ],
        },
      ],
    });
    await lockWaits(db, 1, completing);
    held.release();
    await held.done;

    expect((await completing).status).toBe(204);
    const id = await idOf("alpha.example");
    expect((await viewOf(id)).findings["source.test"]?.value).toBe("seen");
  });

  test("a source's finding with a null value is stored once, and a repeat is skipped", async () => {
    const known = await insertCompany(db, "known.example");
    const unknown = {
      findings: [],
      entities: [
        {
          type: "company",
          domain: "known.example",
          findings: [
            {
              kind: "source.test",
              value: null,
              source: { url: "https://known.example/" },
              seenAt: "2026-12-01T00:00:00Z",
            },
          ],
        },
      ],
    };
    expect((await completeWith(sourceDoc, unknown)).status).toBe(204);
    expect((await viewOf(known.id)).findings["source.test"]).toMatchObject({ value: null });
    expect((await completeWith(sourceDoc, unknown)).status).toBe(204);
    const stored = await db.select({ id: evidence.id }).from(evidence);
    expect(stored).toHaveLength(1);
  });

  test("a known company gets a source's findings once per value: a repeat is skipped, a changed value stored", async () => {
    const known = await insertCompany(db, "known.example");
    const seen = (value: string) => ({
      findings: [],
      entities: [
        {
          type: "company",
          domain: "known.example",
          findings: [
            {
              kind: "source.test",
              value,
              source: { url: "https://known.example/" },
              seenAt: "2026-12-01T00:00:00Z",
            },
          ],
        },
      ],
    });
    for (const value of ["first", "first", "second"]) {
      expect((await completeWith(sourceDoc, seen(value))).status).toBe(204);
    }
    const stored = await db
      .select({ value: evidence.value })
      .from(evidence)
      .where(and(eq(evidence.entityId, known.id), eq(evidence.kind, "source.test")));
    expect(stored.map((r) => r.value).sort()).toEqual(["first", "second"]);
  });

  test("a source's top-level findings are an invalid result", async () => {
    const res = await completeWith(sourceDoc, {
      ...findingResult("company.name", "Acme"),
      entities: [entity("alpha.example")],
    });
    expect(res.status).toBe(422);
    expect(await companyId("alpha.example")).toBeUndefined();
  });

  test("entities from a node that is not a source are an invalid result and store nothing", async () => {
    const doc = { nodes: [click, stepNode("a", "alpha")], edges: [edge("click", "a")] };
    const res = await completeWith(doc, { findings: [], entities: [entity("alpha.example")] });
    expect(res.status).toBe(422);
    expect(await companyId("alpha.example")).toBeUndefined();
  });
});
