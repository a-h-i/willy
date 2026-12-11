import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let pipelineId: string;
let companies: EntityRef[];
let token: string;
let db: Awaited<ReturnType<typeof testApp>>["db"];

beforeEach(async () => {
  ({ app, db } = await testApp());
  companies = [await insertCompany(db, "one.example"), await insertCompany(db, "two.example")];
  pipelineId = await insertPipeline(db, {
    nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
    edges: [edge("a", "b")],
  });
  token = (await createWorkerToken(db, "w")).token;
});

const post = (path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

interface Counts {
  pending: number;
  queued: number;
  waiting: number;
  running: number;
  done: number;
  skipped: number;
  failed: number;
}
interface CountsBody {
  version: number;
  active: { version: number; runs: number }[];
  nodes: { nodeId: string; type: string; counts: Counts; waitReasons: string[] }[];
}

const zero: Counts = {
  pending: 0,
  queued: 0,
  waiting: 0,
  running: 0,
  done: 0,
  skipped: 0,
  failed: 0,
};
const withCounts = (c: Partial<Counts>): Counts => ({ ...zero, ...c });

const countsBody = async (query = ""): Promise<CountsBody> => {
  const res = await app.request(`/pipelines/${pipelineId}/counts${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as CountsBody;
};
const table = async (query = "") =>
  (await countsBody(query)).nodes.map((n) => [n.nodeId, n.counts] as const);

describe("pipeline counts", () => {
  test("list every node of the version in flow order, with zeros, waiting until a worker offers the tool", async () => {
    pipelineId = await insertPipeline(db, {
      nodes: [stepNode("z", "alpha"), stepNode("m", "beta"), stepNode("a", "gamma")],
      edges: [edge("z", "m")],
    });
    const body = await countsBody();
    expect(body).toMatchObject({ version: 1 });
    expect(body.nodes.map((n) => [n.nodeId, n.type])).toEqual([
      ["a", "test.step"],
      ["z", "test.step"],
      ["m", "test.step"],
    ]);
    expect(body.nodes.every((n) => Object.values(n.counts).every((c) => c === 0))).toBe(true);

    for (const entity of companies)
      expect((await post(`/pipelines/${pipelineId}/runs`, { entity })).status).toBe(201);
    const waiting = await countsBody();
    expect(waiting.nodes.map((n) => [n.nodeId, n.counts, n.waitReasons])).toEqual([
      ["a", withCounts({ waiting: 2 }), ["no worker offers tool:gamma"]],
      ["z", withCounts({ waiting: 2 }), ["no worker offers tool:alpha"]],
      ["m", withCounts({ pending: 2 }), []],
    ]);

    await workerApi(app, token, { capabilities: ["tool:alpha", "tool:gamma"] }).sessionId();
    expect(await table()).toEqual([
      ["a", withCounts({ queued: 2 })],
      ["z", withCounts({ queued: 2 })],
      ["m", withCounts({ pending: 2 })],
    ]);
  });

  test("count the nodes of a version's runs by state as a worker completes steps", async () => {
    for (const entity of companies)
      expect((await post(`/pipelines/${pipelineId}/runs`, { entity })).status).toBe(201);
    const api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    await api.complete(job.id, job.leaseToken, findingResult("a.k", 1));
    expect(await table()).toEqual([
      ["a", withCounts({ done: 1, queued: 1 })],
      ["b", withCounts({ pending: 1, queued: 1 })],
    ]);
  });

  test("a node whose job a worker holds counts as running, and the runs filter tells it from queued", async () => {
    for (const entity of companies)
      expect((await post(`/pipelines/${pipelineId}/runs`, { entity })).status).toBe(201);
    const api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });
    const [job] = (await (await api.claim(1)).json()) as { payload: { runId: string } }[];
    if (!job) throw new Error("no job");
    expect(await table()).toEqual([
      ["a", withCounts({ running: 1, queued: 1 })],
      ["b", withCounts({ pending: 2 })],
    ]);
    const runsAt = async (nodeState: string) => {
      const res = await app.request(`/pipelines/${pipelineId}/runs?node=a&nodeState=${nodeState}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { items: { id: string }[] }).items.map((r) => r.id);
    };
    expect(await runsAt("running")).toEqual([job.payload.runId]);
    const queued = await runsAt("queued");
    expect(queued).toHaveLength(1);
    expect(queued).not.toContain(job.payload.runId);
  });

  test("name the versions that have runs in flight, newest first", async () => {
    expect((await countsBody()).active).toEqual([]);
    expect((await post(`/pipelines/${pipelineId}/runs`, { entity: companies[0] })).status).toBe(
      201,
    );
    const saved = await app.request(`/pipelines/${pipelineId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Test",
        doc: { nodes: [stepNode("only", "alpha")], edges: [] },
      }),
    });
    expect(saved.status).toBe(200);
    expect((await countsBody()).active).toEqual([{ version: 1, runs: 1 }]);
    expect((await post(`/pipelines/${pipelineId}/runs`, { entity: companies[1] })).status).toBe(
      201,
    );
    const both = [
      { version: 2, runs: 1 },
      { version: 1, runs: 1 },
    ];
    expect((await countsBody()).active).toEqual(both);
    expect((await countsBody("?version=1")).active).toEqual(both);
  });

  test("a stopped run counts no node as pending, queued or waiting, its leased job included", async () => {
    const [entity] = companies;
    pipelineId = await insertPipeline(db, {
      nodes: [stepNode("a", "alpha"), stepNode("b", "beta"), stepNode("c", "gamma")],
      edges: [edge("b", "c")],
    });
    expect((await post(`/pipelines/${pipelineId}/runs`, { entity })).status).toBe(201);
    const api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });
    const leased = (await (await api.claim(5)).json()) as {
      id: string;
      leaseToken: string;
      payload: { nodeId: string };
    }[];
    const a = leased.find((j) => j.payload.nodeId === "a");
    const b = leased.find((j) => j.payload.nodeId === "b");
    if (!a || !b) throw new Error("expected jobs for a and b");
    expect((await api.fail(a.id, a.leaseToken, "boom", undefined, true)).status).toBe(204);
    const stopped: [string, Counts][] = [
      ["a", withCounts({ failed: 1 })],
      ["b", withCounts({ failed: 1 })],
      ["c", withCounts({ skipped: 1 })],
    ];
    expect(await table()).toEqual(stopped);

    expect((await api.complete(b.id, b.leaseToken, findingResult("b.k", 1))).status).toBe(204);
    expect(await table()).toEqual(stopped);
  });

  test("read the version asked for, and 404 for one the pipeline lacks", async () => {
    expect((await post(`/pipelines/${pipelineId}/runs`, { entity: companies[0] })).status).toBe(
      201,
    );
    const saved = await app.request(`/pipelines/${pipelineId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Test",
        doc: { nodes: [stepNode("only", "alpha")], edges: [] },
      }),
    });
    expect(saved.status).toBe(200);
    expect((await countsBody()).nodes.map((n) => n.nodeId)).toEqual(["only"]);
    const first = await countsBody("?version=1");
    expect(first.version).toBe(1);
    expect(first.nodes.map((n) => [n.nodeId, n.counts.waiting])).toEqual([
      ["a", 1],
      ["b", 0],
    ]);
    expect((await app.request(`/pipelines/${pipelineId}/counts?version=7`)).status).toBe(404);
    expect((await app.request(`/pipelines/${pipelineId}/counts?version=2147483648`)).status).toBe(
      400,
    );
  });

  test("an unknown pipeline is 404", async () => {
    const res = await app.request("/pipelines/00000000-0000-4000-8000-000000000000/counts");
    expect(res.status).toBe(404);
  });
});

describe("the pipeline list", () => {
  test("reads each pipeline's runs in flight and waiting", async () => {
    const list = async () => {
      const res = await app.request("/pipelines");
      return (await res.json()) as { id: string; runs: { active: number; waiting: number } }[];
    };
    const idle = await insertPipeline(db, { nodes: [stepNode("a", "alpha")], edges: [] }, "Idle");
    for (const entity of companies)
      expect((await post(`/pipelines/${pipelineId}/runs`, { entity })).status).toBe(201);
    const runsOf = async (id: string) => (await list()).find((p) => p.id === id)?.runs;
    expect(await runsOf(pipelineId)).toEqual({ active: 2, waiting: 2 });
    expect(await runsOf(idle)).toEqual({ active: 0, waiting: 0 });

    await workerApi(app, token, { capabilities: ["tool:alpha"] }).sessionId();
    expect(await runsOf(pipelineId)).toEqual({ active: 2, waiting: 0 });
  });
});
