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

beforeEach(async () => {
  let db: Awaited<ReturnType<typeof testApp>>["db"];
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

type Row = { version: number; nodeId: string; state: string; count: number };
const counts = async (): Promise<Row[]> => {
  const res = await app.request(`/pipelines/${pipelineId}/counts`);
  expect(res.status).toBe(200);
  return (await res.json()) as Row[];
};

describe("pipeline counts", () => {
  test("count the nodes of a version's runs by stored state", async () => {
    for (const entity of companies)
      expect((await post(`/pipelines/${pipelineId}/runs`, { entity })).status).toBe(201);
    expect(await counts()).toEqual([
      { version: 1, nodeId: "a", state: "queued", count: 2 },
      { version: 1, nodeId: "b", state: "pending", count: 2 },
    ]);

    const api = workerApi(app, token, { capabilities: ["tool:alpha", "tool:beta"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job");
    await api.complete(job.id, job.leaseToken, findingResult("a.k", 1));
    expect(await counts()).toEqual([
      { version: 1, nodeId: "a", state: "done", count: 1 },
      { version: 1, nodeId: "a", state: "queued", count: 1 },
      { version: 1, nodeId: "b", state: "pending", count: 1 },
      { version: 1, nodeId: "b", state: "queued", count: 1 },
    ]);
  });

  test("an unknown pipeline is 404", async () => {
    const res = await app.request("/pipelines/00000000-0000-4000-8000-000000000000/counts");
    expect(res.status).toBe(404);
  });
});
