import { beforeEach, describe, expect, test } from "bun:test";
import type { Capability } from "@willy/shared";
import type { EntityRef, PipelineDoc } from "@willy/shared/engine";
import { silentLogger } from "@willy/shared/log";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { evidence, issues, jobs, runNodes, runs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { issueRecorder } from "../src/issues/record";
import { tick } from "../src/scheduler";
import { createWorkerToken } from "../src/workers/tokens";
import { findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, testDb, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

interface Claimed {
  id: string;
  payload: { runId?: string; nodeId?: string };
  leaseToken: string;
}

let app: App;
let db: Db;
let userId: string;
let token: string;
let t: Date;

const LEASE_MS = 121_000;

const later = (ms: number) => {
  t = new Date(t.getTime() + ms);
};

beforeEach(async () => {
  t = new Date("2026-12-10T10:00:00Z");
  let user: { id: string };
  ({ app, db, user } = await testApp({
    now: () => t,
    issues: issueRecorder(await testDb(), silentLogger, () => t),
  }));
  userId = user.id;
  token = (await createWorkerToken(db, "w")).token;
});

const oneStep: PipelineDoc = { nodes: [stepNode("a", "alpha")], edges: [] };

async function startOn(doc: PipelineDoc, company?: EntityRef): Promise<string> {
  const entity = company ?? (await insertCompany(db, `${crypto.randomUUID()}.example`));
  const pipelineId = await insertPipeline(db, doc);
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity, trigger: { kind: "click", userId } }, { now: t }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  return started.runId;
}

/** A session of the token offering `tool:alpha`, declaring side-effecting the tools in `sideEffect`. */
const worker = (sideEffect: Capability[] = ["tool:alpha"]) =>
  workerApi(app, token, { capabilities: ["tool:alpha"], sideEffect });

async function claimOne(api: ReturnType<typeof worker>): Promise<Claimed> {
  const res = await api.claim(1);
  expect(res.status).toBe(200);
  const [job] = (await res.json()) as Claimed[];
  if (!job) throw new Error("no job leased");
  return job;
}

const runOf = async (runId: string) => (await db.select().from(runs).where(eq(runs.id, runId)))[0];

const nodesOf = (runId: string) =>
  db
    .select({ nodeId: runNodes.nodeId, state: runNodes.state, error: runNodes.error })
    .from(runNodes)
    .where(eq(runNodes.runId, runId))
    .orderBy(asc(runNodes.nodeId));

const jobIssues = () =>
  db
    .select({ level: issues.level, lastMessage: issues.lastMessage })
    .from(issues)
    .where(eq(issues.source, "job"));

const jobOf = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0];

describe("side-effect steps", () => {
  test("a failed side-effect step is never retried and stops the run with its error", async () => {
    const runId = await startOn(oneStep);
    const api = worker();
    const a = await claimOne(api);
    expect((await api.fail(a.id, a.leaseToken, "boom")).status).toBe(204);

    expect(await jobOf(a.id)).toMatchObject({ status: "failed", attempts: 1, lastError: "boom" });
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "a: boom" });
    expect(await nodesOf(runId)).toEqual([{ nodeId: "a", state: "failed", error: "boom" }]);
  });

  test("an invalid result of a side-effect step fails it without a retry and stops the run", async () => {
    const runId = await startOn(oneStep);
    const api = worker();
    const a = await claimOne(api);
    const res = await api.complete(a.id, a.leaseToken, { findings: [{ kind: "a.one" }] });
    expect(res.status).toBe(422);
    const { detail } = (await res.json()) as { detail: string };

    expect(await jobOf(a.id)).toMatchObject({ status: "failed", attempts: 1, lastError: detail });
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: `a: ${detail}` });
  });

  test("two sessions of one token mark only the claims of the session declaring the side effect", async () => {
    const effectApi = worker();
    const plainApi = worker([]);
    const effectRun = await startOn(oneStep);
    const effect = await claimOne(effectApi);
    const plainRun = await startOn(oneStep);
    const plain = await claimOne(plainApi);
    expect([effect.payload.runId, plain.payload.runId]).toEqual([effectRun, plainRun]);

    expect((await effectApi.fail(effect.id, effect.leaseToken, "boom")).status).toBe(204);
    expect((await plainApi.fail(plain.id, plain.leaseToken, "boom")).status).toBe(204);

    expect(await jobOf(effect.id)).toMatchObject({ status: "failed" });
    expect(await runOf(effectRun)).toMatchObject({ state: "stopped", reason: "a: boom" });
    expect(await jobOf(plain.id)).toMatchObject({ status: "queued", attempts: 1 });
    expect(await runOf(plainRun)).toMatchObject({ state: "running", reason: null });
  });

  test("a released side-effect step fails with its outcome unknown and stops the run", async () => {
    const runId = await startOn(oneStep);
    const api = worker();
    const a = await claimOne(api);
    expect((await api.release(a.id, a.leaseToken, "worker stopping")).status).toBe(204);

    const error = "outcome unknown: released (worker stopping)";
    expect(await jobOf(a.id)).toMatchObject({ status: "failed", attempts: 1, lastError: error });
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: `a: ${error}` });
    expect(await nodesOf(runId)).toEqual([{ nodeId: "a", state: "failed", error }]);
    expect(await jobIssues()).toEqual([{ level: "error", lastMessage: error }]);
  });

  test("a released plain step is requeued without using an attempt and the run keeps waiting", async () => {
    const runId = await startOn(oneStep);
    const api = worker([]);
    const a = await claimOne(api);
    expect((await api.release(a.id, a.leaseToken, "worker stopping")).status).toBe(204);

    expect(await jobOf(a.id)).toMatchObject({
      status: "queued",
      attempts: 0,
      lastError: "released: worker stopping",
    });
    expect(await runOf(runId)).toMatchObject({ state: "running", reason: null });
    expect(await jobIssues()).toEqual([]);
  });

  test("an expired side-effect lease fails with its outcome unknown and stops the run", async () => {
    const runId = await startOn(oneStep);
    const a = await claimOne(worker());
    later(LEASE_MS);
    const ticked = await tick(db, t);

    const error = "outcome unknown: lease expired";
    expect(ticked.expired).toMatchObject([{ id: a.id, failed: true, error }]);
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: `a: ${error}` });
    expect(await nodesOf(runId)).toEqual([{ nodeId: "a", state: "failed", error }]);
  });

  test("an expired plain lease is requeued and the run keeps waiting", async () => {
    const runId = await startOn(oneStep);
    const a = await claimOne(worker([]));
    later(LEASE_MS);
    const ticked = await tick(db, t);

    expect(ticked.expired).toMatchObject([{ id: a.id, failed: false, error: "lease expired" }]);
    expect(await jobOf(a.id)).toMatchObject({ status: "queued", lastError: "lease expired" });
    expect(await runOf(runId)).toMatchObject({ state: "running", reason: null });
  });

  test("a person's stop during a leased side-effect step leaves the later completion without effect", async () => {
    const runId = await startOn(oneStep);
    const api = worker();
    const a = await claimOne(api);
    expect((await app.request(`/runs/${runId}/stop`, { method: "POST" })).status).toBe(204);

    const done = await api.complete(a.id, a.leaseToken, findingResult("a.one", 1));
    expect(done.status).toBe(204);
    expect(await db.select().from(evidence).where(eq(evidence.runId, runId))).toEqual([]);
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "stopped by a person" });
    expect(await nodesOf(runId)).toEqual([{ nodeId: "a", state: "failed", error: "run stopped" }]);
  });
});
