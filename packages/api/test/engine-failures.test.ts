import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef, PipelineDoc } from "@willy/shared/engine";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { evidence, issues, jobs, runNodes, runs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { issueRecorder } from "../src/issues/record";
import { enqueue, onJobFailed } from "../src/jobs/queue";
import { tick } from "../src/scheduler";
import { createWorkerToken } from "../src/workers/tokens";
import { edge, findingResult, insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { captureRefresh, testApp, testDb, workerApi } from "./helpers";

onJobFailed("ping", async (tx, job) => {
  if ((job.payload as { message?: string }).message === "explode")
    await tx.execute(sql`SELECT 1/0`);
});

type App = Awaited<ReturnType<typeof testApp>>["app"];

interface Claimed {
  id: string;
  payload: { nodeId?: string };
  leaseToken: string;
}

const LEASE_MS = 121_000;

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;
let token: string;
let t: Date;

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
  company = await insertCompany(db);
  token = (await createWorkerToken(db, "w")).token;
});

async function startOn(doc: PipelineDoc): Promise<string> {
  const pipelineId = await insertPipeline(db, doc);
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }, { now: t }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  return started.runId;
}

const worker = (...capabilities: string[]) => workerApi(app, token, { capabilities });

async function claim(api: ReturnType<typeof worker>, max = 5): Promise<Claimed[]> {
  const res = await api.claim(max);
  expect(res.status).toBe(200);
  return (await res.json()) as Claimed[];
}

async function claimNode(api: ReturnType<typeof worker>, nodeId: string): Promise<Claimed> {
  const job = (await claim(api)).find((j) => j.payload.nodeId === nodeId);
  if (!job) throw new Error(`no job for ${nodeId}`);
  return job;
}

const runOf = async (runId: string) => (await db.select().from(runs).where(eq(runs.id, runId)))[0];

const nodesOf = (runId: string) =>
  db
    .select({ nodeId: runNodes.nodeId, state: runNodes.state, error: runNodes.error })
    .from(runNodes)
    .where(eq(runNodes.runId, runId))
    .orderBy(asc(runNodes.nodeId));

const jobOf = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0];

const evidenceCount = async () => (await db.select().from(evidence)).length;

const twoRoots = { nodes: [stepNode("a", "alpha"), stepNode("b", "beta")], edges: [] };

describe("step failures", () => {
  test("a final failure stops the run and cancels its other queued job", async () => {
    const runId = await startOn(twoRoots);
    const api = worker("tool:alpha");
    const a = await claimNode(api, "a");
    expect((await api.fail(a.id, a.leaseToken, "boom", undefined, true)).status).toBe(204);

    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "a: boom" });
    expect(await nodesOf(runId)).toEqual([
      { nodeId: "a", state: "failed", error: "boom" },
      { nodeId: "b", state: "failed", error: "run stopped" },
    ]);
    expect(await db.select().from(jobs).where(eq(jobs.status, "queued"))).toEqual([]);
    const cancelled = await db
      .select({ status: jobs.status, lastError: jobs.lastError })
      .from(jobs)
      .where(and(eq(jobs.type, "step"), eq(jobs.lastError, "run stopped")));
    expect(cancelled).toEqual([{ status: "failed", lastError: "run stopped" }]);
    expect(await claim(worker("tool:beta"))).toEqual([]);
  });

  test("a failure with attempts left requeues the job and the run keeps waiting", async () => {
    const runId = await startOn(twoRoots);
    const api = worker("tool:alpha");
    const a = await claimNode(api, "a");
    expect((await api.fail(a.id, a.leaseToken, "flaky")).status).toBe(204);

    expect(await jobOf(a.id)).toMatchObject({ status: "queued", attempts: 1 });
    expect(await runOf(runId)).toMatchObject({ state: "running", reason: null });
    expect(await nodesOf(runId)).toEqual([
      { nodeId: "a", state: "queued", error: null },
      { nodeId: "b", state: "queued", error: null },
    ]);
  });

  test("a reaped last attempt stops the run", async () => {
    const runId = await startOn({ nodes: [stepNode("a", "alpha")], edges: [] });
    for (let attempt = 1; attempt <= 3; attempt++) {
      await claimNode(worker("tool:alpha"), "a");
      later(LEASE_MS);
      if (attempt < 3) await claim(worker("tool:gamma"));
      later(60_000);
    }
    const ticked = await tick(db, t);

    expect(ticked.expired).toMatchObject([{ failed: true, error: "lease expired" }]);
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "a: lease expired" });
  });

  test("a result with one invalid finding stores none of its findings", async () => {
    const runId = await startOn({ nodes: [stepNode("a", "alpha")], edges: [] });
    const [valid] = findingResult("company.name", "Acme").findings;
    const partial = {
      findings: [
        valid,
        { kind: "company.size", value: 40, source: {}, seenAt: "2026-12-01T00:00:00Z" },
      ],
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const api = worker("tool:alpha");
      const a = await claimNode(api, "a");
      const res = await api.complete(a.id, a.leaseToken, partial);
      expect(res.status).toBe(422);
      if (attempt === 1) {
        expect(await runOf(runId)).toMatchObject({ state: "running" });
        expect(await evidenceCount()).toBe(0);
      }
      later(60_000);
    }

    const run = await runOf(runId);
    expect(run?.state).toBe("stopped");
    expect(run?.reason).toBe(
      "a: findings.1.source.url: Invalid input: expected string, received undefined",
    );
    expect(await evidenceCount()).toBe(0);
  });

  test("a node whose call cannot be built stops the run and the step before it is not re-run", async () => {
    const runId = await startOn({
      nodes: [stepNode("a", "alpha"), stepNode("b", "beta", true)],
      edges: [edge("a", "b")],
    });
    const api = worker("tool:alpha", "tool:beta");
    const a = await claimNode(api, "a");
    const res = await api.complete(a.id, a.leaseToken, findingResult("company.name", "Acme"));
    expect(res.status).toBe(204);

    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "b: build failed" });
    expect(await nodesOf(runId)).toEqual([
      { nodeId: "a", state: "done", error: null },
      { nodeId: "b", state: "failed", error: "build failed" },
    ]);
    expect(await jobOf(a.id)).toMatchObject({ status: "done", attempts: 1 });
    expect(await db.select().from(jobs).where(eq(jobs.status, "queued"))).toEqual([]);
    expect(await evidenceCount()).toBe(1);
  });

  test("a leased job of a stopped run completes with no evidence and the run stays stopped", async () => {
    const runId = await startOn(twoRoots);
    const api = worker("tool:alpha", "tool:beta");
    const claimed = await claim(api);
    const a = claimed.find((j) => j.payload.nodeId === "a");
    const b = claimed.find((j) => j.payload.nodeId === "b");
    if (!a || !b) throw new Error("expected jobs for a and b");
    await api.fail(a.id, a.leaseToken, "boom", undefined, true);

    const res = await api.complete(b.id, b.leaseToken, findingResult("company.size", 40));
    expect(res.status).toBe(204);
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "a: boom" });
    expect(await nodesOf(runId)).toEqual([
      { nodeId: "a", state: "failed", error: "boom" },
      { nodeId: "b", state: "failed", error: "run stopped" },
    ]);
    expect(await evidenceCount()).toBe(0);
  });

  test("a leased job of a stopped run that fails with attempts left is not claimable again", async () => {
    const runId = await startOn(twoRoots);
    const api = worker("tool:alpha", "tool:beta");
    const claimed = await claim(api);
    const a = claimed.find((j) => j.payload.nodeId === "a");
    const b = claimed.find((j) => j.payload.nodeId === "b");
    if (!a || !b) throw new Error("expected jobs for a and b");
    await api.fail(a.id, a.leaseToken, "boom", undefined, true);
    expect((await api.fail(b.id, b.leaseToken, "flaky")).status).toBe(204);
    later(600_000);

    expect(await claim(worker("tool:beta"))).toEqual([]);
    expect(await jobOf(b.id)).toMatchObject({ status: "failed", lastError: "run stopped" });
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "a: boom" });
    expect(await nodesOf(runId)).toEqual([
      { nodeId: "a", state: "failed", error: "boom" },
      { nodeId: "b", state: "failed", error: "run stopped" },
    ]);
  });

  test("a leased job of a stopped run whose lease is reaped is not claimable again", async () => {
    const runId = await startOn(twoRoots);
    const api = worker("tool:alpha", "tool:beta");
    const claimed = await claim(api);
    const a = claimed.find((j) => j.payload.nodeId === "a");
    const b = claimed.find((j) => j.payload.nodeId === "b");
    if (!a || !b) throw new Error("expected jobs for a and b");
    await api.fail(a.id, a.leaseToken, "boom", undefined, true);
    later(LEASE_MS);
    expect((await tick(db, t)).expired).toMatchObject([{ id: b.id, failed: false }]);
    later(600_000);

    expect(await claim(worker("tool:beta"))).toEqual([]);
    expect(await jobOf(b.id)).toMatchObject({ status: "failed", lastError: "run stopped" });
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "a: boom" });
  });

  test("a throwing failure handler is recorded as an issue and stops neither another job's reap nor a claim", async () => {
    const runId = await startOn({ nodes: [stepNode("a", "alpha")], edges: [] });
    const { id: pingId } = await enqueue(db, "ping", { message: "explode" }, { now: t });
    await claim(worker("job:ping", "tool:alpha"));
    await db.update(jobs).set({ maxAttempts: 1 });
    later(LEASE_MS);
    await enqueue(db, "ping", { message: "hi" }, { now: t });

    const claimed = await claim(worker("job:ping"));
    expect(claimed).toHaveLength(1);
    expect(await jobOf(pingId)).toMatchObject({ status: "failed", lastError: "lease expired" });
    expect(await runOf(runId)).toMatchObject({ state: "stopped", reason: "a: lease expired" });
    const recorded = await db
      .select({ kind: issues.kind, lastMessage: issues.lastMessage })
      .from(issues)
      .where(inArray(issues.kind, ["apply:ping", "apply:step"]));
    expect(recorded).toEqual([{ kind: "apply:ping", lastMessage: "division by zero" }]);
  });

  test("a failure the engine cannot apply still stops the run and is recorded as an issue", async () => {
    const runId = await startOn({ nodes: [stepNode("a", "alpha")], edges: [] });
    await db.execute(sql`
      CREATE FUNCTION refuse_explode() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.error = 'explode' THEN RAISE EXCEPTION 'node write refused'; END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`
      CREATE TRIGGER refuse_explode BEFORE UPDATE ON run_nodes
      FOR EACH ROW EXECUTE FUNCTION refuse_explode()`);
    try {
      const api = worker("tool:alpha");
      const a = await claimNode(api, "a");
      expect((await api.fail(a.id, a.leaseToken, "explode", undefined, true)).status).toBe(204);
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_explode ON run_nodes`);
      await db.execute(sql`DROP FUNCTION refuse_explode()`);
    }

    const run = await runOf(runId);
    expect(run?.state).toBe("stopped");
    expect(run?.reason).toStartWith("a: ");
    expect(run?.reason).toContain("node write refused");
    expect(await nodesOf(runId)).toEqual([{ nodeId: "a", state: "failed", error: "run stopped" }]);
    const recorded = await db
      .select({ kind: issues.kind, lastMessage: issues.lastMessage })
      .from(issues)
      .where(eq(issues.kind, "apply:step"));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.lastMessage).toContain("node write refused");
  });

  test("a step's failure whose handler throws still refreshes the pipelines page", async () => {
    await startOn({ nodes: [stepNode("a", "alpha")], edges: [] });
    await db.execute(sql`
      CREATE FUNCTION refuse_explode_run() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.state = 'stopped' THEN RAISE EXCEPTION 'run write refused'; END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`
      CREATE TRIGGER refuse_explode_run BEFORE UPDATE ON runs
      FOR EACH ROW EXECUTE FUNCTION refuse_explode_run()`);
    const refresh = captureRefresh();
    try {
      const api = worker("tool:alpha");
      const a = await claimNode(api, "a");
      refresh.messages.length = 0;
      expect((await api.fail(a.id, a.leaseToken, "explode", undefined, true)).status).toBe(204);
    } finally {
      refresh.restore();
      await db.execute(sql`DROP TRIGGER refuse_explode_run ON runs`);
      await db.execute(sql`DROP FUNCTION refuse_explode_run()`);
    }

    const recorded = await db
      .select({ lastMessage: issues.lastMessage })
      .from(issues)
      .where(eq(issues.kind, "apply:step"));
    expect(recorded[0]?.lastMessage).toContain("run write refused");
    expect(refresh.messages.map((m) => m.subject)).toContain("refresh.pipelines");
  });

  test("a failure the engine cannot apply cancels the run's other queued job", async () => {
    const runId = await startOn(twoRoots);
    await db.execute(sql`
      CREATE FUNCTION refuse_explode() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.error = 'explode' THEN RAISE EXCEPTION 'node write refused'; END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`
      CREATE TRIGGER refuse_explode BEFORE UPDATE ON run_nodes
      FOR EACH ROW EXECUTE FUNCTION refuse_explode()`);
    try {
      const api = worker("tool:alpha");
      const a = await claimNode(api, "a");
      expect((await api.fail(a.id, a.leaseToken, "explode", undefined, true)).status).toBe(204);
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_explode ON run_nodes`);
      await db.execute(sql`DROP FUNCTION refuse_explode()`);
    }

    expect(await runOf(runId)).toMatchObject({ state: "stopped" });
    expect(await nodesOf(runId)).toEqual([
      { nodeId: "a", state: "failed", error: "run stopped" },
      { nodeId: "b", state: "failed", error: "run stopped" },
    ]);
    expect(await db.select().from(jobs).where(eq(jobs.status, "queued"))).toEqual([]);
    expect(await claim(worker("tool:beta"))).toEqual([]);
  });

  test("a finding about a company willy does not have is refused as an invalid result", async () => {
    const runId = await startOn({ nodes: [stepNode("a", "alpha")], edges: [] });
    const api = worker("tool:alpha");
    const a = await claimNode(api, "a");
    const result = findingResult("company.name", "Acme");
    const [finding] = result.findings;
    const res = await api.complete(a.id, a.leaseToken, {
      findings: [{ ...finding, subject: { type: "company", domain: "other.example" } }],
    });

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "invalid_result",
      detail: "finding 0: no company other.example",
    });
    expect(await jobOf(a.id)).toMatchObject({
      status: "queued",
      lastError: "finding 0: no company other.example",
    });
    expect(await nodesOf(runId)).toEqual([{ nodeId: "a", state: "queued", error: null }]);
    expect(await evidenceCount()).toBe(0);
  });
});
