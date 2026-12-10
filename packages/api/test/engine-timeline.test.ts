import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { companies, jobs } from "../src/db/schema";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let company: EntityRef;
let pipelineId: string;
let token: string;

beforeEach(async () => {
  ({ app, db } = await testApp());
  company = await insertCompany(db);
  pipelineId = await insertPipeline(db, {
    nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
    edges: [edge("a", "b")],
  });
  token = (await createWorkerToken(db, "w")).token;
});

interface Timeline {
  state: string;
  reason: string | null;
  version: number;
  nodes: { nodeId: string; state: string; waitReason: string | null; evidenceCount: number }[];
}

const timeline = async (entity = company): Promise<Timeline[]> => {
  const res = await app.request(`/entities/${entity.type}/${entity.id}/runs`);
  expect(res.status).toBe(200);
  return (await res.json()) as Timeline[];
};

describe("the run timeline", () => {
  test("a run waits for a tool no live session offers, queues once one does, and completes", async () => {
    const started = await app.request(`/pipelines/${pipelineId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity: company }),
    });
    expect(started.status).toBe(201);

    const [waiting] = await timeline();
    expect(waiting).toMatchObject({ state: "waiting", version: 1 });
    expect(waiting?.nodes.find((n) => n.nodeId === "a")?.waitReason).toBe(
      "no worker offers tool:alpha",
    );
    expect(waiting?.nodes.find((n) => n.nodeId === "b")).toMatchObject({
      state: "pending",
      waitReason: null,
    });

    const api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });
    await api.sessionId();
    const [queued] = await timeline();
    expect(queued?.state).toBe("queued");
    expect(queued?.nodes.find((n) => n.nodeId === "a")?.waitReason).toBeNull();

    const [job] = (await (await api.claim(5)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    expect((await timeline())[0]?.state).toBe("running");

    expect((await api.complete(job.id, job.leaseToken, findingResult("a.k", 1))).status).toBe(204);
    const [afterA] = await timeline();
    expect(afterA?.nodes.find((n) => n.nodeId === "a")).toMatchObject({
      state: "done",
      evidenceCount: 1,
    });
    expect(afterA?.state).toBe("queued");

    const [second] = (await (await api.claim(5)).json()) as { id: string; leaseToken: string }[];
    if (!second) throw new Error("no second job");
    await api.complete(second.id, second.leaseToken, findingResult("b.k", 2));
    expect((await timeline())[0]).toMatchObject({ state: "done", reason: null });
  });

  test("a job needing two capabilities that no single session offers reads as waiting on a single worker", async () => {
    await app.request(`/pipelines/${pipelineId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity: company }),
    });
    await db.update(jobs).set({ requires: ["tool:alpha", "tool:gamma"] });
    await workerApi(app, token, { capabilities: ["tool:alpha"] }).sessionId();
    await workerApi(app, token, { capabilities: ["tool:gamma"] }).sessionId();
    const [run] = await timeline();
    expect(run?.nodes.find((n) => n.nodeId === "a")?.waitReason).toBe(
      "no single worker offers tool:alpha, tool:gamma",
    );
  });

  test("an LLM step waits while no live session offers one of its connectors exactly, and is claimed once one does", async () => {
    const A = "llm:ollama:m:latest";
    const B = "llm:gemini:m";
    await app.request(`/pipelines/${pipelineId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity: company }),
    });
    await db.update(jobs).set({ requires: [], requiresAny: [A, B] });
    await workerApi(app, token, { capabilities: [`${B}:search`] }).sessionId();
    const [waiting] = await timeline();
    expect(waiting?.state).toBe("waiting");
    expect(waiting?.nodes.find((n) => n.nodeId === "a")?.waitReason).toBe(
      `no worker offers any of ${A}, ${B}`,
    );

    const api = workerApi(app, token, { capabilities: [B] });
    await api.sessionId();
    const [queued] = await timeline();
    expect(queued?.state).toBe("queued");
    expect(queued?.nodes.find((n) => n.nodeId === "a")?.waitReason).toBeNull();
    const [job] = (await (await api.claim(5)).json()) as { connector?: string }[];
    expect(job?.connector).toBe(B);
  });

  test("runs of another entity are not listed, and a company the API does not have is 404", async () => {
    const other = await insertCompany(db, "other.example");
    expect(await timeline(other)).toEqual([]);
    const ghost = await app.request("/entities/company/00000000-0000-4000-8000-000000000000/runs");
    expect(ghost.status).toBe(404);
    const wrongType = await app.request(`/entities/lead/${company.id}/runs`);
    expect(wrongType.status).toBe(400);
  });
});

describe("what a run view says about its run", () => {
  const send = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("names its pipeline and company and what started it, a subscription included", async () => {
    await db.update(companies).set({ name: "Acme Inc" });
    const created = await send("/pipelines", {
      name: "Emitter",
      doc: {
        nodes: [
          { id: "click", type: "click", config: {} },
          stepNode("a", "alpha"),
          { id: "out", type: "output", config: {} },
        ],
        edges: [edge("click", "a"), edge("a", "out")],
      },
    });
    const emitter = ((await created.json()) as { id: string }).id;
    const subscribed = await send("/pipelines", {
      name: "Follower",
      doc: {
        nodes: [
          {
            id: "sub",
            type: "subscribe",
            config: { outputs: [{ pipelineId: emitter, nodeId: "out" }] },
          },
          stepNode("b", "beta"),
        ],
        edges: [edge("sub", "b")],
      },
    });
    const follower = ((await subscribed.json()) as { id: string }).id;
    await send(`/pipelines/${emitter}/runs`, { entity: company });
    const api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });
    const [job] = (await (await api.claim(5)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    await api.complete(job.id, job.leaseToken, { findings: [] });

    const runs = (await timeline()) as unknown as {
      pipelineId: string;
      pipelineName: string;
      trigger: string;
      entity: unknown;
    }[];
    const entity = { type: "company", id: company.id, name: "Acme Inc" };
    expect(runs.find((r) => r.pipelineId === emitter)).toMatchObject({
      pipelineName: "Emitter",
      trigger: "click",
      entity,
    });
    expect(runs.find((r) => r.pipelineId === follower)).toMatchObject({
      pipelineName: "Follower",
      trigger: "subscribe",
      entity,
    });
  });

  test("lists nodes in flow order, not by id", async () => {
    const flow = await insertPipeline(db, {
      nodes: [stepNode("a", "alpha"), stepNode("m", "beta"), stepNode("z", "gamma")],
      edges: [edge("z", "m"), edge("m", "a")],
    });
    await app.request(`/pipelines/${flow}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity: company }),
    });
    const run = (await timeline()).find((r) => r.nodes.some((n) => n.nodeId === "z"));
    expect(run?.nodes.map((n) => n.nodeId)).toEqual(["z", "m", "a"]);
  });
});

describe("the run timeline limit", () => {
  test("returns the newest runs up to the limit, newest first", async () => {
    let t = new Date("2026-12-10T10:00:00Z");
    ({ app, db } = await testApp({ now: () => t }));
    company = await insertCompany(db);
    const inline = await insertPipeline(db, {
      nodes: [{ id: "br", type: "branch", config: { condition: "true" } }],
      edges: [],
    });
    for (let i = 0; i < 3; i++) {
      const res = await app.request(`/pipelines/${inline}/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entity: company }),
      });
      expect(res.status).toBe(201);
      t = new Date(t.getTime() + 60_000);
    }
    const created = async (query: string) => {
      const res = await app.request(`/entities/company/${company.id}/runs${query}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { createdAt: string }[]).map((r) => r.createdAt);
    };

    expect(await created("?limit=2")).toEqual([
      "2026-12-10T10:02:00.000Z",
      "2026-12-10T10:01:00.000Z",
    ]);
    expect(await created("")).toHaveLength(3);
    const refused = await app.request(`/entities/company/${company.id}/runs?limit=0`);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ issues: [{ path: ["limit"] }] });
  });
});
