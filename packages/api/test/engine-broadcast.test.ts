import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef, JsonValue } from "@willy/shared/engine";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { runNodes, runs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { captureBroadcasts, testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;
let broadcasts: ReturnType<typeof captureBroadcasts>;

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  company = await insertCompany(db, "loman.example");
  broadcasts = captureBroadcasts();
});

afterEach(() => broadcasts.restore());

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const broadcastNode = (id: string, subject: string, payload?: string) => ({
  id,
  type: "broadcast",
  config: payload === undefined ? { subject } : { subject, payload },
});

const link = (from: string, to: string) => ({
  from: { node: from, port: "out" },
  to: { node: to, port: "in" },
});

/** Saves a pipeline through the routes, `versions` times; returns its id. */
async function savePipeline(doc: unknown, versions = 1): Promise<string> {
  const created = await send("POST", "/pipelines", { name: "Tell", doc });
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  for (let v = 1; v < versions; v++) {
    expect((await send("PUT", `/pipelines/${id}`, { name: "Tell", doc })).status).toBe(200);
  }
  return id;
}

async function runOn(pipelineId: string, entity: EntityRef | null, input?: JsonValue) {
  const now = new Date("2026-12-11T09:30:00.000Z");
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity, trigger: { kind: "click", userId, input } }, { now }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  const [run] = await db.select().from(runs).where(eq(runs.id, started.runId));
  const nodes = await db
    .select()
    .from(runNodes)
    .where(eq(runNodes.runId, started.runId))
    .orderBy(asc(runNodes.nodeId));
  return { runId: started.runId, run, nodes, at: now.toISOString() };
}

const issuePaths = async (res: Response) => {
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string; issues: { path: (string | number)[] }[] };
  return body.issues.map((i) => i.path.join("."));
};

describe("broadcast node", () => {
  test("publishes the pipeline, version, run, node, entity, payload and time on its subject after the run's commit, then takes out", async () => {
    const pipelineId = await savePipeline(
      {
        nodes: [
          broadcastNode("tell", "lead.ready", '{"domain": entity.domain, "via": trigger.kind}'),
          broadcastNode("again", "lead.told"),
        ],
        edges: [link("tell", "again")],
      },
      2,
    );

    const { runId, run, nodes, at } = await runOn(pipelineId, company);

    expect(run?.state).toBe("done");
    expect(nodes.map((n) => [n.nodeId, n.state, n.ports, n.outcome])).toEqual([
      ["again", "done", ["out"], null],
      ["tell", "done", ["out"], null],
    ]);
    expect(broadcasts.messages).toEqual([
      {
        subject: "lead.ready",
        data: {
          pipeline: { id: pipelineId, version: 2 },
          run: runId,
          node: "tell",
          entity: company,
          payload: { domain: "loman.example", via: "click" },
          at,
        },
      },
      {
        subject: "lead.told",
        data: {
          pipeline: { id: pipelineId, version: 2 },
          run: runId,
          node: "again",
          entity: company,
          payload: null,
          at,
        },
      },
    ]);
  });

  test("in a run without an entity the message's entity is null", async () => {
    const pipelineId = await savePipeline({
      nodes: [broadcastNode("tell", "daily", "trigger.input")],
      edges: [],
    });

    const { run } = await runOn(pipelineId, null, { n: 3 });

    expect(run?.state).toBe("done");
    expect(broadcasts.messages).toMatchObject([
      { subject: "daily", data: { entity: null, payload: { n: 3 } } },
    ]);
  });

  test("a payload over 64 KiB fails the node and publishes nothing", async () => {
    const pipelineId = await savePipeline({
      nodes: [broadcastNode("tell", "big", "trigger.input")],
      edges: [],
    });

    const { run, nodes } = await runOn(pipelineId, null, "x".repeat(64 * 1024));

    expect(run?.state).toBe("stopped");
    expect(nodes[0]).toMatchObject({ state: "failed" });
    expect(nodes[0]?.error).toContain("64 KiB");
    expect(broadcasts.messages).toEqual([]);
  });

  test("a payload of exactly 64 KiB publishes, and one under 64 Ki characters but over 64 KiB in UTF-8 fails", async () => {
    const pipelineId = await savePipeline({
      nodes: [broadcastNode("tell", "edge", "trigger.input")],
      edges: [],
    });

    const atLimit = await runOn(pipelineId, null, "x".repeat(64 * 1024 - 2));
    expect(atLimit.run?.state).toBe("done");
    expect(broadcasts.messages).toHaveLength(1);

    const multibyte = await runOn(pipelineId, null, "é".repeat(40_000));
    expect(multibyte.run?.state).toBe("stopped");
    expect(multibyte.nodes[0]?.error).toContain("64 KiB");
    expect(broadcasts.messages).toHaveLength(1);
  });

  test("a payload that errors fails the node, stops the run and publishes only the earlier node's message", async () => {
    const pipelineId = await savePipeline({
      nodes: [broadcastNode("first", "first"), broadcastNode("tell", "broken", 'view["none"]')],
      edges: [link("first", "tell")],
    });

    const { run, nodes } = await runOn(pipelineId, company);

    expect(run?.state).toBe("stopped");
    expect(nodes.map((n) => [n.nodeId, n.state])).toEqual([
      ["first", "done"],
      ["tell", "failed"],
    ]);
    expect(run?.reason).toStartWith("tell: payload: ");
    expect(broadcasts.messages).toEqual([{ subject: "first", data: expect.anything() }]);
  });

  test("a save is refused for a subject that is not dot-separated lowercase words of at most 8 parts, or a payload that does not compile", async () => {
    const save = (config: Record<string, unknown>) =>
      send("POST", "/pipelines", {
        name: "Bad",
        doc: { nodes: [{ id: "tell", type: "broadcast", config }], edges: [] },
      });

    for (const subject of [
      "",
      "Lead",
      "lead..ready",
      "lead.>",
      "lead.*",
      ".lead",
      "a.b.c.d.e.f.g.h.i",
    ]) {
      expect(await issuePaths(await save({ subject }))).toEqual(["doc.nodes.0.config.subject"]);
    }
    expect(await issuePaths(await save({ subject: "lead", payload: "entity." }))).toEqual([
      "doc.nodes.0.config.payload",
    ]);
    expect((await save({ subject: "a.b-c.d_e.f.g.h.i.j1" })).status).toBe(201);
  });
});

describe("broadcast after a step", () => {
  test("a refused step result publishes nothing; the accepted retry publishes once", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [
        stepNode("a", "alpha"),
        { id: "tell", type: "broadcast", config: { subject: "acme.done" } },
      ],
      edges: [edge("a", "tell")],
    });
    await db.transaction((tx) =>
      startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
    );
    const api = workerApi(app, (await createWorkerToken(db, "w")).token, {
      capabilities: ["tool:alpha"],
    });
    const claimOne = async () => {
      const res = await api.claim(5);
      const [job] = (await res.json()) as { id: string; leaseToken: string }[];
      if (!job) throw new Error("no job claimed");
      return job;
    };
    const [finding] = findingResult("company.name", "Acme").findings;

    const first = await claimOne();
    const refused = await api.complete(first.id, first.leaseToken, {
      findings: [{ ...finding, subject: { type: "company", domain: "other.example" } }],
    });
    expect(refused.status).toBe(422);
    expect(broadcasts.messages).toEqual([]);

    await db.execute(sql`UPDATE jobs SET run_after = now() WHERE id = ${first.id}`);
    const second = await claimOne();
    const accepted = await api.complete(second.id, second.leaseToken, { findings: [finding] });
    expect(accepted.status).toBe(204);
    expect(broadcasts.messages.map((m) => m.subject)).toEqual(["acme.done"]);
  });
});
