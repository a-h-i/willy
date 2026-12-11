import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { runNodes, runs } from "../src/db/schema";
import { advance, startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import {
  findingResult,
  insertCompany,
  insertPipeline,
  portEdge,
  stepNode,
  waitNode,
} from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  company = await insertCompany(db);
});

async function start(pipelineId: string): Promise<string> {
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  return started.runId;
}

const decide = (runId: string, nodeId: string, ports: string[]) =>
  db.transaction((tx) =>
    advance(tx, runId, { nodeId, decided: { ports, outcome: { by: "test" } } }),
  );

const nodesOf = (runId: string) =>
  db
    .select({
      nodeId: runNodes.nodeId,
      state: runNodes.state,
      ports: runNodes.ports,
      outcome: runNodes.outcome,
      error: runNodes.error,
      startedAt: runNodes.startedAt,
    })
    .from(runNodes)
    .where(eq(runNodes.runId, runId))
    .orderBy(asc(runNodes.nodeId));

const runState = async (runId: string) =>
  (await db.select({ state: runs.state }).from(runs).where(eq(runs.id, runId)))[0]?.state;

describe("a wait node", () => {
  test("holds the run until a decision, which takes its ports and settles the run", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [waitNode("w"), stepNode("y", "yes"), stepNode("n", "no")],
      edges: [portEdge("w", "yes", "y"), portEdge("w", "no", "n")],
    });
    const runId = await start(pipelineId);
    const [held] = await nodesOf(runId).then((ns) => ns.filter((n) => n.nodeId === "w"));
    expect(held).toMatchObject({ state: "held", ports: [] });
    expect(held?.startedAt).not.toBeNull();
    expect(await runState(runId)).toBe("running");

    expect(await decide(runId, "w", ["no"])).toBe(true);
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "n", state: "queued" },
      { nodeId: "w", state: "done", ports: ["no"], outcome: { by: "test" } },
      { nodeId: "y", state: "skipped" },
    ]);
  });

  test("a decision with nothing after it ends the run done", async () => {
    const pipelineId = await insertPipeline(db, { nodes: [waitNode("w")], edges: [] });
    const runId = await start(pipelineId);
    expect(await decide(runId, "w", ["yes"])).toBe(true);
    expect(await runState(runId)).toBe("done");
  });

  test("a decision on a node that is not held is refused", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [waitNode("w"), stepNode("a", "alpha")],
      edges: [],
    });
    const runId = await start(pipelineId);
    expect(await decide(runId, "a", ["out"])).toBe(false);
    expect(await decide(runId, "w", ["yes"])).toBe(true);
    expect(await decide(runId, "w", ["no"])).toBe(false);
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "a", state: "queued" },
      { nodeId: "w", state: "done", ports: ["yes"] },
    ]);
  });

  test("a decision on a port outside the node's out ports is refused and the node stays held", async () => {
    const pipelineId = await insertPipeline(db, { nodes: [waitNode("w")], edges: [] });
    const runId = await start(pipelineId);
    await expect(decide(runId, "w", ["maybe"])).rejects.toThrow("maybe");
    expect(await nodesOf(runId)).toMatchObject([{ nodeId: "w", state: "held" }]);
    expect(await runState(runId)).toBe("running");
  });

  test("a stop by a person closes the held node and a later decision is refused", async () => {
    const pipelineId = await insertPipeline(db, { nodes: [waitNode("w")], edges: [] });
    const runId = await start(pipelineId);
    expect((await app.request(`/runs/${runId}/stop`, { method: "POST" })).status).toBe(204);
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "w", state: "failed", error: "run stopped" },
    ]);
    expect(await decide(runId, "w", ["yes"])).toBe(false);
  });

  test("a failed parallel step stops the run and closes the held node", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [waitNode("w"), stepNode("a", "alpha")],
      edges: [],
    });
    const runId = await start(pipelineId);
    const token = (await createWorkerToken(db, "w")).token;
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job leased");
    expect((await api.fail(job.id, job.leaseToken, "boom", undefined, true)).status).toBe(204);
    expect(await runState(runId)).toBe("stopped");
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "a", state: "failed", error: "boom" },
      { nodeId: "w", state: "failed", error: "run stopped" },
    ]);
    expect(await decide(runId, "w", ["yes"])).toBe(false);
  });

  test("a step failure the engine cannot apply stops the run and closes the held node", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [waitNode("w"), stepNode("a", "alpha")],
      edges: [],
    });
    const runId = await start(pipelineId);
    const token = (await createWorkerToken(db, "w")).token;
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job leased");
    await db.execute(sql`
      CREATE FUNCTION refuse_explode_held() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.error = 'explode' THEN RAISE EXCEPTION 'node write refused'; END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`
      CREATE TRIGGER refuse_explode_held BEFORE UPDATE ON run_nodes
      FOR EACH ROW EXECUTE FUNCTION refuse_explode_held()`);
    try {
      expect((await api.fail(job.id, job.leaseToken, "explode", undefined, true)).status).toBe(204);
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_explode_held ON run_nodes`);
      await db.execute(sql`DROP FUNCTION refuse_explode_held()`);
    }

    expect(await runState(runId)).toBe("stopped");
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "a", state: "failed", error: "run stopped" },
      { nodeId: "w", state: "failed", error: "run stopped" },
    ]);
    expect(await decide(runId, "w", ["yes"])).toBe(false);
  });

  test("a held run keeps the company's one active run of its pipeline until it is decided", async () => {
    const pipelineId = await insertPipeline(db, { nodes: [waitNode("w")], edges: [] });
    const runId = await start(pipelineId);
    const again = () =>
      db.transaction((tx) =>
        startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
      );

    expect(await again()).toEqual({ skipped: "active_run" });
    expect(await decide(runId, "w", ["yes"])).toBe(true);
    expect(await again()).toHaveProperty("runId");
  });
});

describe("a held node in the views", () => {
  const HELD = "waiting for a person";

  test("reads held with its reason, and its run reads waiting", async () => {
    const pipelineId = await insertPipeline(db, { nodes: [waitNode("w")], edges: [] });
    const runId = await start(pipelineId);
    const run = (await (await app.request(`/runs/${runId}`)).json()) as {
      state: string;
      nodes: { nodeId: string; state: string; waitReason: string | null }[];
    };
    expect(run.state).toBe("waiting");
    expect(run.nodes).toMatchObject([{ nodeId: "w", state: "held", waitReason: HELD }]);
    const timeline = (await (await app.request(`/entities/company/${company.id}/runs`)).json()) as {
      state: string;
    }[];
    expect(timeline).toMatchObject([{ state: "waiting" }]);
  });

  test("counts in waiting with its reason, filters as waiting and counts as a waiting run", async () => {
    const pipelineId = await insertPipeline(db, { nodes: [waitNode("w")], edges: [] });
    const runId = await start(pipelineId);
    const counts = (await (await app.request(`/pipelines/${pipelineId}/counts`)).json()) as {
      nodes: { nodeId: string; counts: Record<string, number>; waitReasons: string[] }[];
    };
    expect(counts.nodes).toEqual([
      {
        nodeId: "w",
        type: "test.wait",
        counts: { pending: 0, queued: 0, waiting: 1, running: 0, done: 0, skipped: 0, failed: 0 },
        waitReasons: [HELD],
      },
    ] as never);
    const page = (await (
      await app.request(`/pipelines/${pipelineId}/runs?node=w&nodeState=waiting`)
    ).json()) as { items: { id: string }[] };
    expect(page.items.map((r) => r.id)).toEqual([runId]);
    const queued = (await (
      await app.request(`/pipelines/${pipelineId}/runs?node=w&nodeState=queued`)
    ).json()) as { items: unknown[] };
    expect(queued.items).toEqual([]);
    const list = (await (await app.request("/pipelines")).json()) as {
      id: string;
      runs: { active: number; waiting: number };
    }[];
    expect(list.find((p) => p.id === pipelineId)?.runs).toEqual({ active: 1, waiting: 1 });
  });

  test("a decided node leaves waiting", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [waitNode("w"), waitNode("x")],
      edges: [portEdge("w", "yes", "x")],
    });
    const runId = await start(pipelineId);
    await decide(runId, "w", ["yes"]);
    const counts = (await (await app.request(`/pipelines/${pipelineId}/counts`)).json()) as {
      nodes: { nodeId: string; counts: { waiting: number; done: number } }[];
    };
    expect(counts.nodes).toMatchObject([
      { nodeId: "w", counts: { waiting: 0, done: 1 } },
      { nodeId: "x", counts: { waiting: 1, done: 0 } },
    ]);
  });
});

describe("a join below a held node", () => {
  test("waits for the decision, then runs", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [waitNode("w"), stepNode("a", "alpha"), stepNode("j", "join")],
      edges: [portEdge("w", "yes", "j"), portEdge("a", "out", "j")],
    });
    const runId = await start(pipelineId);
    const token = (await createWorkerToken(db, "w")).token;
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job leased");
    expect((await api.complete(job.id, job.leaseToken, findingResult("a.one", 1))).status).toBe(
      204,
    );
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "a", state: "done" },
      { nodeId: "j", state: "pending" },
      { nodeId: "w", state: "held" },
    ]);
    expect(await runState(runId)).toBe("running");

    expect(await decide(runId, "w", ["yes"])).toBe(true);
    expect(await nodesOf(runId)).toMatchObject([
      { nodeId: "a", state: "done" },
      { nodeId: "j", state: "queued" },
      { nodeId: "w", state: "done", ports: ["yes"] },
    ]);
  });
});
