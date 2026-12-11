import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let clock: Date;

beforeEach(async () => {
  clock = new Date("2026-12-10T10:00:00Z");
  ({ app, db } = await testApp({ now: () => clock }));
});

const start = async (pipelineId: string, entity?: EntityRef) => {
  const res = await app.request(`/pipelines/${pipelineId}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(entity ? { entity } : {}),
  });
  expect(res.status).toBe(201);
  clock = new Date(clock.getTime() + 60_000);
  return ((await res.json()) as { runId: string }).runId;
};

interface Page {
  items: { id: string; version: number; entity: { name: string } | null }[];
  nextCursor: string | null;
}
const runs = async (id: string, query = ""): Promise<Page> => {
  const res = await app.request(`/pipelines/${id}/runs${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Page;
};

const twoStep = () =>
  insertPipeline(db, {
    nodes: [stepNode("a", "alpha"), stepNode("b", "beta")],
    edges: [edge("a", "b")],
  });

describe("a pipeline's runs", () => {
  test("come newest first across pages", async () => {
    const pipelineId = await twoStep();
    const ids: string[] = [];
    for (const domain of ["one.example", "two.example", "three.example"]) {
      ids.push(await start(pipelineId, await insertCompany(db, domain)));
    }
    const first = await runs(pipelineId, "?limit=2");
    expect(first.items.map((r) => r.id)).toEqual(ids.slice(1).reverse());
    expect(first.items[0]?.entity?.name).toBe("three.example");
    expect(first.nextCursor).not.toBeNull();
    const second = await runs(pipelineId, `?limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((r) => r.id)).toEqual(ids.slice(0, 1));
    expect(second.nextCursor).toBeNull();
  });

  test("list a source run with no entity", async () => {
    const pipelineId = await insertPipeline(db, {
      nodes: [{ id: "click", type: "click", config: {} }, stepNode("a", "alpha")],
      edges: [edge("click", "a")],
    });
    const runId = await start(pipelineId);
    const page = await runs(pipelineId);
    expect(page.items).toMatchObject([{ id: runId, entity: null }]);
  });

  test("filter by version", async () => {
    const pipelineId = await twoStep();
    const first = await start(pipelineId, await insertCompany(db, "one.example"));
    const saved = await app.request(`/pipelines/${pipelineId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Test",
        doc: { nodes: [stepNode("a", "alpha")], edges: [] },
      }),
    });
    expect(saved.status).toBe(200);
    const second = await start(pipelineId, await insertCompany(db, "two.example"));
    const ids = async (v: number) =>
      (await runs(pipelineId, `?version=${v}`)).items.map((r) => r.id);
    expect(await ids(1)).toEqual([first]);
    expect(await ids(2)).toEqual([second]);
  });

  test("filter by node and its state, waiting meaning no live session offers the tool", async () => {
    const pipelineId = await twoStep();
    const runId = await start(pipelineId, await insertCompany(db));
    const ids = async (q: string) => (await runs(pipelineId, q)).items.map((r) => r.id);

    expect(await ids("?node=a&nodeState=waiting")).toEqual([runId]);
    expect(await ids("?node=a&nodeState=queued")).toEqual([]);
    expect(await ids("?node=b&nodeState=pending")).toEqual([runId]);
    expect(await ids("?node=a")).toEqual([runId]);
    expect(await ids("?node=zz")).toEqual([]);

    const { token } = await createWorkerToken(db, "w");
    await workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] }).sessionId();
    expect(await ids("?node=a&nodeState=waiting")).toEqual([]);
    expect(await ids("?node=a&nodeState=queued")).toEqual([runId]);
  });

  test("page by id among runs started at the same time", async () => {
    const pipelineId = await twoStep();
    const ids: string[] = [];
    for (const domain of ["one.example", "two.example", "three.example"]) {
      ids.push(await start(pipelineId, await insertCompany(db, domain)));
      clock = new Date("2026-12-10T10:00:00Z");
    }
    const first = await runs(pipelineId, "?limit=2");
    expect(first.items).toHaveLength(2);
    const second = await runs(pipelineId, `?limit=2&cursor=${first.nextCursor}`);
    const rest = ids.filter((id) => !first.items.some((r) => r.id === id));
    expect(second.items.map((r) => r.id)).toEqual(rest);
    expect(second.nextCursor).toBeNull();
  });

  test("are 404 for an unknown pipeline or version and 400 for a node state alone", async () => {
    const pipelineId = await twoStep();
    const missing = "00000000-0000-4000-8000-000000000000";
    expect((await app.request(`/pipelines/${missing}/runs`)).status).toBe(404);
    expect((await app.request(`/pipelines/${pipelineId}/runs?version=9`)).status).toBe(404);
    expect((await app.request(`/pipelines/${pipelineId}/runs?version=2147483648`)).status).toBe(
      400,
    );
    const refused = await app.request(`/pipelines/${pipelineId}/runs?nodeState=done`);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "invalid_request",
      issues: [{ path: ["nodeState"] }],
    });
  });
});
