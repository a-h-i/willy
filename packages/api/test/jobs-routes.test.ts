import { beforeEach, describe, expect, test } from "bun:test";
import { SESSION_HEADER } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { issues, jobs } from "../src/db/schema";
import { newRouter } from "../src/http";
import { issueRecorder } from "../src/issues/record";
import { enqueue } from "../src/jobs/queue";
import { jobRoutes } from "../src/jobs/routes";
import { createWorkerToken } from "../src/workers/tokens";
import { captureLogs, testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let tokenA: string;
let tokenB: string;

const headers = (token: string, session: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  [SESSION_HEADER]: session,
});
const pinger = (token = tokenA) => workerApi(app, token, { capabilities: ["job:ping"] });

beforeEach(async () => {
  ({ app, db } = await testApp());
  tokenA = (await createWorkerToken(db, "a")).token;
  tokenB = (await createWorkerToken(db, "b")).token;
});

const resetQueue = () => db.delete(jobs);

async function claimPing(api = pinger()) {
  await enqueue(db, "ping", { message: "hi" });
  const res = await api.claim();
  const [job] = (await res.json()) as { id: string; leaseToken: string }[];
  if (!job) throw new Error("expected a job");
  return job;
}

describe("job routes", () => {
  test("claim returns leased jobs for an authenticated worker", async () => {
    await enqueue(db, "ping", { message: "hi" });
    const res = await pinger().claim();
    expect(res.status).toBe(200);
    const jobs = (await res.json()) as { type: string; payload: unknown; attempt: number }[];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      type: "ping",
      payload: { message: "hi" },
      attempt: 1,
      leaseSeconds: 120,
    });
  });

  test("claim without a valid token is 401", async () => {
    expect((await pinger("nope").claim()).status).toBe(401);
  });

  test("invalid claim body is 400 with issues", async () => {
    const api = pinger();
    const res = await app.request(`/workers/session/${await api.sessionId()}/claim`, {
      method: "POST",
      headers: headers(tokenA, await api.sessionId()),
      body: JSON.stringify({ max: 0 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });

  test("malformed job id is 400", async () => {
    const res = await pinger().fail("not-a-uuid", crypto.randomUUID(), "boom");
    expect(res.status).toBe(400);
  });

  test("empty queue with waitSeconds 0 returns []", async () => {
    const res = await pinger().claim();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("long-poll returns a job enqueued during the wait", async () => {
    const api = pinger();
    await api.sessionId();
    setTimeout(() => void enqueue(db, "ping", { message: "late" }), 300);
    const started = Date.now();
    const res = await api.claim(1, 2);
    expect(((await res.json()) as unknown[]).length).toBe(1);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test("long-poll gives up with [] after waitSeconds", async () => {
    const res = await pinger().claim(1, 1);
    expect(await res.json()).toEqual([]);
  });

  test("a valid result completes the job", async () => {
    const api = pinger();
    const job = await claimPing(api);
    const res = await api.complete(job.id, job.leaseToken, { echoed: "hi", at: "now" });
    expect(res.status).toBe(204);
  });

  test("POST /jobs/:id/complete with an old lease returns 409", async () => {
    const api = pinger();
    const job = await claimPing(api);
    const res = await api.complete(job.id, crypto.randomUUID(), { echoed: "hi", at: "now" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "lease_lost" });
  });

  test("invalid result fails the job with 422", async () => {
    const api = pinger();
    const job = await claimPing(api);
    const res = await api.complete(job.id, job.leaseToken, { wrong: true });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "invalid_result" });
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("queued");
  });

  test("another worker cannot complete, fail or release a job it didn't lease (409)", async () => {
    const job = await claimPing(pinger(tokenA));
    const other = pinger(tokenB);
    const result = await other.complete(job.id, job.leaseToken, { echoed: "hi", at: "now" });
    const failed = await other.fail(job.id, job.leaseToken, "x");
    const released = await other.release(job.id, job.leaseToken, "quota");
    expect([result.status, failed.status, released.status]).toEqual([409, 409, 409]);
  });

  test("fail returns the job to the queue", async () => {
    const api = pinger();
    const job = await claimPing(api);
    const res = await api.fail(job.id, job.leaseToken, "boom");
    expect(res.status).toBe(204);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row).toMatchObject({ status: "queued", lastError: "boom" });
  });

  test("a fail with a retry time requeues the job then, using the attempt", async () => {
    const api = pinger();
    const job = await claimPing(api);
    const retryAt = new Date(Date.now() + 5 * 60_000);
    expect((await api.fail(job.id, job.leaseToken, "robots", retryAt.toISOString())).status).toBe(
      204,
    );
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row).toMatchObject({ status: "queued", attempts: 1 });
    expect(row?.runAfter.toISOString()).toBe(retryAt.toISOString());
  });

  test("a retry time sooner than the backoff keeps the backoff, and one past an hour is capped", async () => {
    const api = pinger();
    const soon = await claimPing(api);
    const before = Date.now();
    await api.fail(soon.id, soon.leaseToken, "x", new Date(before + 1000).toISOString());
    const [early] = await db.select().from(jobs).where(eq(jobs.id, soon.id));
    expect(early?.runAfter.getTime()).toBeGreaterThanOrEqual(before + 20_000);
    await resetQueue();
    const late = await claimPing(api);
    await api.fail(late.id, late.leaseToken, "x", new Date(before + 86_400_000).toISOString());
    const [capped] = await db.select().from(jobs).where(eq(jobs.id, late.id));
    expect(capped?.runAfter.getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  test("release answers 204 and records no issue", async () => {
    const recording = newRouter();
    recording.route(
      "/",
      jobRoutes(db, undefined, { issues: issueRecorder(db, captureLogs().logger) }),
    );
    const api = pinger();
    const job = await claimPing(api);
    const res = await recording.request(`/jobs/${job.id}/release`, {
      method: "POST",
      headers: headers(tokenA, await api.sessionId()),
      body: JSON.stringify({ leaseToken: job.leaseToken, reason: "search:tavily quota exhausted" }),
    });
    expect(res.status).toBe(204);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row).toMatchObject({
      status: "queued",
      attempts: 0,
      lastError: "released: search:tavily quota exhausted",
    });
    expect(await db.select().from(issues)).toEqual([]);
  });

  test("release with a stale lease token is 409 lease_lost and changes nothing", async () => {
    const api = pinger();
    const job = await claimPing(api);
    const [before] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    const res = await api.release(job.id, crypto.randomUUID(), "quota");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "lease_lost" });
    const [after] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(after).toEqual(before);
  });

  test("a reason of 201 characters or with a NUL is 400", async () => {
    const api = pinger();
    const job = await claimPing(api);
    for (const reason of ["x".repeat(201), "quota\u0000"]) {
      const res = await api.release(job.id, job.leaseToken, reason);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_request" });
    }
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("leased");
  });

  test("release needs the worker token: a session cookie alone is 401", async () => {
    const api = pinger();
    const job = await claimPing(api);
    const res = await app.request(`/jobs/${job.id}/release`, {
      method: "POST",
      headers: { "content-type": "application/json", [SESSION_HEADER]: await api.sessionId() },
      body: JSON.stringify({ leaseToken: job.leaseToken, reason: "quota" }),
    });
    expect(res.status).toBe(401);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("leased");
  });

  test("POST /jobs/ping enqueues a ping a worker completes with its echo", async () => {
    const created = await app.request("/jobs/ping", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const api = pinger();
    const claimed = (await (await api.claim()).json()) as { id: string; leaseToken: string }[];
    expect(claimed[0]?.id).toBe(id);
    const result = { echoed: "hello", at: "2026-12-01T10:00:00Z" };
    const done = await api.complete(id, claimed[0]?.leaseToken ?? "", result);
    expect(done.status).toBe(204);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
    expect(row).toMatchObject({ type: "ping", status: "done", attempts: 1, result });
  });

  test("GET /openapi.json includes the job and session routes", async () => {
    const spec = (await (await app.request("/openapi.json")).json()) as {
      paths: Record<string, unknown>;
    };
    for (const path of [
      "/jobs/ping",
      "/jobs/{id}/complete",
      "/jobs/{id}/fail",
      "/jobs/{id}/release",
      "/workers/session",
      "/workers/session/{id}",
      "/workers/session/{id}/claim",
      "/workers/session/{id}/heartbeat",
      "/workers/session/{id}/report",
    ])
      expect(spec.paths).toHaveProperty(path);
  });

  test("a throwing applier returns 500 apply_failed and leaves the job leased", async () => {
    const logs = captureLogs();
    const failing = newRouter();
    failing.route(
      "/",
      jobRoutes(db, undefined, {
        issues: issueRecorder(db, logs.logger),
        apply: {
          ping: async (tx) => {
            await tx.update(jobs).set({ lastError: "partial write" });
            throw new Error("boom");
          },
        },
      }),
    );
    const api = pinger();
    const job = await claimPing(api);
    const res = await failing.request(`/jobs/${job.id}/complete`, {
      method: "POST",
      headers: headers(tokenA, await api.sessionId()),
      body: JSON.stringify({ leaseToken: job.leaseToken, result: { echoed: "hi", at: "now" } }),
    });
    expect(res.status).toBe(500);
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: 50,
        jobId: job.id,
        err: expect.objectContaining({ message: "boom" }),
      }),
    );
    expect(await res.json()).toEqual({ error: "apply_failed" });
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row).toMatchObject({ status: "leased", result: null, lastError: null });
  });

  test("an aborted poll leases nothing", async () => {
    await enqueue(db, "ping", { message: "hi" });
    const api = pinger();
    const controller = new AbortController();
    controller.abort();
    const res = await app.request(`/workers/session/${await api.sessionId()}/claim`, {
      method: "POST",
      headers: headers(tokenA, await api.sessionId()),
      body: JSON.stringify({ want: ["job:ping"], max: 1, waitSeconds: 0 }),
      signal: controller.signal,
    });
    expect(await res.json()).toEqual([]);
    const [row] = await db.select().from(jobs);
    expect(row?.status).toBe("queued");
  });
});
