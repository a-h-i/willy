import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef, PipelineDoc } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { jobs, runs } from "../src/db/schema";
import { createWorkerToken } from "../src/workers/tokens";
import { findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { captureRefresh, testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let company: EntityRef;
let pipelineId: string;
let token: string;
let refresh: ReturnType<typeof captureRefresh>;

const DOC: PipelineDoc = { nodes: [stepNode("a", "alpha")], edges: [] };

beforeEach(async () => {
  ({ app, db } = await testApp());
  company = await insertCompany(db, "acme.example");
  pipelineId = await insertPipeline(db, DOC);
  token = (await createWorkerToken(db, "w")).token;
  refresh = captureRefresh();
});

afterEach(() => refresh.restore());

const published = () => refresh.messages.some((m) => m.subject === "refresh.pipelines");
const clear = () => {
  refresh.messages.length = 0;
};

const start = async () => {
  const res = await app.request(`/pipelines/${pipelineId}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: company }),
  });
  expect(res.status).toBe(201);
};

/** A worker offering the step's tool with its session open and the messages so far cleared. */
const worker = async () => {
  const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
  await api.sessionId();
  clear();
  return api;
};

const claimOne = async (api: Awaited<ReturnType<typeof worker>>) => {
  const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
  if (!job) throw new Error("no job leased");
  return job;
};

describe("pipelines topic", () => {
  test("a click start publishes pipelines", async () => {
    await start();
    expect(published()).toBe(true);
  });

  test("a lease and a completed step each publish pipelines", async () => {
    await start();
    const api = await worker();
    const job = await claimOne(api);
    expect(published()).toBe(true);
    clear();
    const res = await api.complete(job.id, job.leaseToken, findingResult("a.one", 1));
    expect(res.status).toBe(204);
    expect(published()).toBe(true);
  });

  test("a final failure publishes pipelines", async () => {
    await start();
    const api = await worker();
    const job = await claimOne(api);
    clear();
    await api.fail(job.id, job.leaseToken, "boom", undefined, true);
    expect(published()).toBe(true);
  });

  test("a non-final failure and a release each publish pipelines", async () => {
    await start();
    const api = await worker();
    const failed = await claimOne(api);
    clear();
    expect((await api.fail(failed.id, failed.leaseToken, "flaky")).status).toBe(204);
    expect(published()).toBe(true);
    await db.update(jobs).set({ runAfter: new Date(0) });
    const held = await claimOne(api);
    clear();
    expect((await api.release(held.id, held.leaseToken, "shutting down")).status).toBe(204);
    expect(published()).toBe(true);
  });

  test("creating and saving a pipeline each publish pipelines", async () => {
    const body = JSON.stringify({ name: "P", doc: DOC });
    const headers = { "content-type": "application/json" };
    const created = await app.request("/pipelines", { method: "POST", headers, body });
    expect(created.status).toBe(201);
    expect(published()).toBe(true);
    clear();
    const { id } = (await created.json()) as { id: string };
    const saved = await app.request(`/pipelines/${id}`, { method: "PUT", headers, body });
    expect(saved.status).toBe(200);
    expect(published()).toBe(true);
  });

  test("a session opening publishes pipelines and a heartbeat does not", async () => {
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    await api.sessionId();
    expect(published()).toBe(true);
    clear();
    expect((await api.heartbeat()).status).toBe(200);
    expect(refresh.messages.map((m) => m.subject)).toEqual(["refresh.workers"]);
  });

  test("an empty claim publishes nothing", async () => {
    const api = await worker();
    expect((await (await api.claim(1)).json()) as unknown[]).toEqual([]);
    expect(refresh.messages).toEqual([]);
  });

  test("a completion for a run already stopped does not publish pipelines", async () => {
    await start();
    const api = await worker();
    const job = await claimOne(api);
    await db.update(runs).set({ state: "stopped", reason: "stopped", finishedAt: new Date() });
    clear();
    const res = await api.complete(job.id, job.leaseToken, findingResult("a.one", 1));
    expect(res.status).toBe(204);
    expect(published()).toBe(false);
  });
});
