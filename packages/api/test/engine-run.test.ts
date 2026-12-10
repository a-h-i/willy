import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { evidence, jobs, runNodes, runs } from "../src/db/schema";
import { nodeTypes, registerNodeType, startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;
let pipelineId: string;
let token: string;

interface Claimed {
  id: string;
  type: string;
  payload: unknown;
  leaseToken: string;
}

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  company = await insertCompany(db);
  pipelineId = await insertPipeline(db, {
    nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
    edges: [edge("a", "b")],
  });
  token = (await createWorkerToken(db, "w")).token;
});

const start = () =>
  db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
  );

async function claimOne(api: ReturnType<typeof workerApi>): Promise<Claimed[]> {
  const res = await api.claim(5);
  expect(res.status).toBe(200);
  return (await res.json()) as Claimed[];
}

describe("a run of two steps", () => {
  test("runs each step through the queue and ends done with evidence from both", async () => {
    const started = await start();
    if (!("runId" in started)) throw new Error("run not started");
    const { runId } = started;
    const api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });

    const [first, ...none] = await claimOne(api);
    expect(none).toEqual([]);
    expect(first).toMatchObject({
      type: "step",
      payload: { runId, nodeId: "a", call: { kind: "tool", tool: "alpha", input: {} } },
    });
    if (!first) throw new Error("no job");
    expect(await start()).toEqual({ skipped: "active_run" });
    const done = await api.complete(
      first.id,
      first.leaseToken,
      findingResult("company.name", "Acme"),
    );
    expect(done.status).toBe(204);

    const [second] = await claimOne(api);
    expect(second).toMatchObject({
      type: "step",
      payload: { runId, nodeId: "b", call: { kind: "tool", tool: "beta", input: {} } },
    });
    if (!second) throw new Error("no job");
    const [job] = await db.select().from(jobs).where(eq(jobs.id, second.id));
    expect(job?.requires).toEqual(["tool:beta"]);
    const last = await api.complete(
      second.id,
      second.leaseToken,
      findingResult("company.size", 40),
    );
    expect(last.status).toBe(204);

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run).toMatchObject({ state: "done", reason: null });
    expect(run?.finishedAt).not.toBeNull();
    const nodes = await db
      .select({ nodeId: runNodes.nodeId, state: runNodes.state, ports: runNodes.ports })
      .from(runNodes)
      .where(eq(runNodes.runId, runId))
      .orderBy(asc(runNodes.nodeId));
    expect(nodes).toEqual([
      { nodeId: "a", state: "done", ports: ["out"] },
      { nodeId: "b", state: "done", ports: ["out"] },
    ]);
    const found = await db
      .select({
        kind: evidence.kind,
        value: evidence.value,
        runId: evidence.runId,
        nodeId: evidence.nodeId,
        sourceKind: evidence.sourceKind,
        entityId: evidence.entityId,
      })
      .from(evidence)
      .orderBy(asc(evidence.nodeId));
    expect(found).toEqual([
      {
        kind: "company.name",
        value: "Acme",
        runId,
        nodeId: "a",
        sourceKind: "step",
        entityId: company.id,
      },
      {
        kind: "company.size",
        value: 40,
        runId,
        nodeId: "b",
        sourceKind: "step",
        entityId: company.id,
      },
    ]);
    expect(await start()).toHaveProperty("runId");
  });
});

test("registering a node type twice throws", () => {
  const def = nodeTypes().get("test.step");
  if (!def) throw new Error("test.step not registered");
  expect(() => registerNodeType(def, async () => ({ ports: [] }))).toThrow(
    "node type test.step already registered",
  );
});
