import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { evidence, jobs, runs } from "../src/db/schema";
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

beforeEach(async () => {
  ({ app, db } = await testApp());
  company = await insertCompany(db, "acme.example");
  pipelineId = await insertPipeline(db, { nodes: [stepNode("a", "alpha")], edges: [] });
  token = (await createWorkerToken(db, "w")).token;
  refresh = captureRefresh();
});

afterEach(() => refresh.restore());

const start = () =>
  app.request(`/pipelines/${pipelineId}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: company }),
  });

const startRun = async () => {
  const res = await start();
  expect(res.status).toBe(201);
  return ((await res.json()) as { runId: string }).runId;
};

const stop = (runId: string) => app.request(`/runs/${runId}/stop`, { method: "POST" });

const read = async (runId: string) => {
  const res = await app.request(`/runs/${runId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as {
    state: string;
    reason: string | null;
    finishedAt: string | null;
    nodes: { nodeId: string; state: string }[];
  };
};

describe("stop a run", () => {
  test("a waiting run reads stopped, its job is not claimable and the entity can start again", async () => {
    const runId = await startRun();
    expect((await stop(runId)).status).toBe(204);
    const run = await read(runId);
    expect(run).toMatchObject({ state: "stopped", reason: "stopped by a person" });
    expect(run.finishedAt).not.toBeNull();
    expect(run.nodes).toMatchObject([{ nodeId: "a", state: "failed" }]);
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    expect((await (await api.claim(1)).json()) as unknown[]).toEqual([]);
    expect((await start()).status).toBe(201);
  });

  test("a leased job completed after the stop writes no evidence and the run stays stopped", async () => {
    const runId = await startRun();
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job leased");
    expect((await stop(runId)).status).toBe(204);
    const done = await api.complete(job.id, job.leaseToken, findingResult("a.one", 1));
    expect(done.status).toBe(204);
    expect(await db.select().from(evidence).where(eq(evidence.runId, runId))).toEqual([]);
    expect(await read(runId)).toMatchObject({ state: "stopped", reason: "stopped by a person" });
  });

  test("a leased job released after the stop is cancelled, not queued again", async () => {
    const runId = await startRun();
    const api = workerApi(app, token, { capabilities: ["tool:alpha"] });
    const [job] = (await (await api.claim(1)).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("no job leased");
    expect((await stop(runId)).status).toBe(204);
    expect((await api.release(job.id, job.leaseToken, "worker stopping")).status).toBe(204);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row).toMatchObject({ status: "failed", lastError: "run stopped" });
  });

  test("a finished run is 409 not_running", async () => {
    const runId = await startRun();
    await db.update(runs).set({ state: "done", finishedAt: new Date() }).where(eq(runs.id, runId));
    const res = await stop(runId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "not_running" });
  });

  test("an unknown run is 404", async () => {
    expect((await stop(crypto.randomUUID())).status).toBe(404);
  });

  test("a stop publishes pipelines", async () => {
    const runId = await startRun();
    refresh.messages.length = 0;
    expect((await stop(runId)).status).toBe(204);
    expect(refresh.messages.map((m) => m.subject)).toContain("refresh.pipelines");
  });
});
