import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { issues, jobs } from "../src/db/schema";
import { newRouter } from "../src/http";
import { issueRecorder } from "../src/issues/record";
import { enqueue } from "../src/jobs/queue";
import { jobRoutes } from "../src/jobs/routes";
import { createWorkerToken } from "../src/workers/tokens";
import { captureLogs, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let tokenA: string;
let tokenB: string;

const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
const post = (path: string, token: string, body: unknown) =>
  app.request(path, { method: "POST", headers: headers(token), body: JSON.stringify(body) });
const claimBody = { capabilities: ["job:ping"], max: 1, waitSeconds: 0 };

beforeEach(async () => {
  ({ app, db } = await testApp());
  tokenA = (await createWorkerToken(db, "a")).token;
  tokenB = (await createWorkerToken(db, "b")).token;
});

async function claimPing(token = tokenA) {
  await enqueue(db, "ping", { message: "hi" });
  const res = await post("/jobs/claim", token, claimBody);
  const [job] = (await res.json()) as { id: string; leaseToken: string }[];
  if (!job) throw new Error("expected a job");
  return job;
}

describe("job routes", () => {
  test("claim returns leased jobs for an authenticated worker", async () => {
    await enqueue(db, "ping", { message: "hi" });
    const res = await post("/jobs/claim", tokenA, claimBody);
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
    expect((await post("/jobs/claim", "nope", claimBody)).status).toBe(401);
  });

  test("invalid claim body is 400 with issues", async () => {
    const res = await post("/jobs/claim", tokenA, { max: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });

  test("malformed job id is 400", async () => {
    const res = await post("/jobs/not-a-uuid/heartbeat", tokenA, {
      leaseToken: crypto.randomUUID(),
    });
    expect(res.status).toBe(400);
  });

  test("empty queue with waitSeconds 0 returns []", async () => {
    const res = await post("/jobs/claim", tokenA, claimBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("long-poll returns a job enqueued during the wait", async () => {
    setTimeout(() => void enqueue(db, "ping", { message: "late" }), 300);
    const started = Date.now();
    const res = await post("/jobs/claim", tokenA, { ...claimBody, waitSeconds: 2 });
    expect(((await res.json()) as unknown[]).length).toBe(1);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test("long-poll gives up with [] after waitSeconds", async () => {
    const res = await post("/jobs/claim", tokenA, { ...claimBody, waitSeconds: 1 });
    expect(await res.json()).toEqual([]);
  });

  test("heartbeat extends a held lease and 409s on a lost one", async () => {
    const job = await claimPing();
    const ok = await post(`/jobs/${job.id}/heartbeat`, tokenA, { leaseToken: job.leaseToken });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ leaseSeconds: 120 });
    const lost = await post(`/jobs/${job.id}/heartbeat`, tokenA, {
      leaseToken: crypto.randomUUID(),
    });
    expect(lost.status).toBe(409);
    expect(await lost.json()).toEqual({ error: "lease_lost" });
  });

  test("a valid result completes the job", async () => {
    const job = await claimPing();
    const res = await post(`/jobs/${job.id}/result`, tokenA, {
      leaseToken: job.leaseToken,
      result: { echoed: "hi", at: "now" },
    });
    expect(res.status).toBe(204);
  });

  test("POST /jobs/:id/result with an old lease returns 409", async () => {
    const job = await claimPing();
    const res = await post(`/jobs/${job.id}/result`, tokenA, {
      leaseToken: crypto.randomUUID(),
      result: { echoed: "hi", at: "now" },
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "lease_lost" });
  });

  test("invalid result fails the job with 422", async () => {
    const job = await claimPing();
    const res = await post(`/jobs/${job.id}/result`, tokenA, {
      leaseToken: job.leaseToken,
      result: { wrong: true },
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "invalid_result" });
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("queued");
  });

  test("another worker cannot complete, heartbeat or fail a job it didn't lease (409)", async () => {
    const job = await claimPing(tokenA);
    const result = await post(`/jobs/${job.id}/result`, tokenB, {
      leaseToken: job.leaseToken,
      result: { echoed: "hi", at: "now" },
    });
    const beat = await post(`/jobs/${job.id}/heartbeat`, tokenB, { leaseToken: job.leaseToken });
    const failed = await post(`/jobs/${job.id}/fail`, tokenB, {
      leaseToken: job.leaseToken,
      error: "x",
    });
    expect([result.status, beat.status, failed.status]).toEqual([409, 409, 409]);
  });

  test("fail returns the job to the queue", async () => {
    const job = await claimPing();
    const res = await post(`/jobs/${job.id}/fail`, tokenA, {
      leaseToken: job.leaseToken,
      error: "boom",
    });
    expect(res.status).toBe(204);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row).toMatchObject({ status: "queued", lastError: "boom" });
  });

  test("release answers 204 and records no issue", async () => {
    const recording = newRouter();
    recording.route(
      "/",
      jobRoutes(db, undefined, { issues: issueRecorder(db, captureLogs().logger) }),
    );
    const job = await claimPing();
    const res = await recording.request(`/jobs/${job.id}/release`, {
      method: "POST",
      headers: headers(tokenA),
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
    const job = await claimPing();
    const [before] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    const res = await post(`/jobs/${job.id}/release`, tokenA, {
      leaseToken: crypto.randomUUID(),
      reason: "quota",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "lease_lost" });
    const [after] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(after).toEqual(before);
  });

  test("a reason of 201 characters or with a NUL is 400", async () => {
    const job = await claimPing();
    for (const reason of ["x".repeat(201), "quota\u0000"]) {
      const res = await post(`/jobs/${job.id}/release`, tokenA, {
        leaseToken: job.leaseToken,
        reason,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_request" });
    }
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("leased");
  });

  test("release needs the worker token: a session cookie alone is 401", async () => {
    const job = await claimPing();
    const res = await app.request(`/jobs/${job.id}/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ leaseToken: job.leaseToken, reason: "quota" }),
    });
    expect(res.status).toBe(401);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("leased");
  });

  test("claim records the worker's capabilities", async () => {
    await post("/jobs/claim", tokenA, { ...claimBody, capabilities: ["job:ping", "llm:ollama"] });
    const workers = (await (await app.request("/workers")).json()) as {
      name: string;
      capabilities: string[];
    }[];
    expect(workers.find((w) => w.name === "a")?.capabilities).toEqual(["job:ping", "llm:ollama"]);
  });

  test("a claim stores the worker's base prompts and GET /workers serves them", async () => {
    const prompts = [{ task: "qualify", version: "qualify-v2", template: "Judge {{guidance}}" }];
    await post("/jobs/claim", tokenA, { ...claimBody, prompts });
    const workers = (await (await app.request("/workers")).json()) as {
      name: string;
      prompts: unknown[];
    }[];
    expect(workers.find((w) => w.name === "a")?.prompts).toEqual(prompts);
  });

  test("a claim reporting the same task twice is rejected", async () => {
    const p = { task: "qualify", version: "v1", template: "t" };
    const res = await post("/jobs/claim", tokenA, { ...claimBody, prompts: [p, p] });
    expect(res.status).toBe(400);
  });

  test("a later claim replaces the stored prompts", async () => {
    const prompts = [{ task: "qualify", version: "qualify-v2", template: "Judge {{guidance}}" }];
    await post("/jobs/claim", tokenA, { ...claimBody, prompts });
    await post("/jobs/claim", tokenA, { ...claimBody, prompts: [] });
    const workers = (await (await app.request("/workers")).json()) as {
      name: string;
      prompts: unknown[];
    }[];
    expect(workers.find((w) => w.name === "a")?.prompts).toEqual([]);
  });

  test("POST /jobs/ping enqueues a ping a worker completes with its echo", async () => {
    const created = await app.request("/jobs/ping", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const claimed = (await (await post("/jobs/claim", tokenA, claimBody)).json()) as {
      id: string;
      leaseToken: string;
    }[];
    expect(claimed[0]?.id).toBe(id);
    const result = { echoed: "hello", at: "2026-12-01T10:00:00Z" };
    const done = await post(`/jobs/${id}/result`, tokenA, {
      leaseToken: claimed[0]?.leaseToken,
      result,
    });
    expect(done.status).toBe(204);
    const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
    expect(row).toMatchObject({ type: "ping", status: "done", attempts: 1, result });
  });

  test("GET /openapi.json includes the job routes", async () => {
    const spec = (await (await app.request("/openapi.json")).json()) as {
      paths: Record<string, unknown>;
    };
    for (const path of [
      "/jobs/ping",
      "/jobs/claim",
      "/jobs/{id}/heartbeat",
      "/jobs/{id}/result",
      "/jobs/{id}/fail",
      "/jobs/{id}/release",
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
    const job = await claimPing();
    const res = await failing.request(`/jobs/${job.id}/result`, {
      method: "POST",
      headers: headers(tokenA),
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
    const controller = new AbortController();
    controller.abort();
    const res = await app.request("/jobs/claim", {
      method: "POST",
      headers: headers(tokenA),
      body: JSON.stringify(claimBody),
      signal: controller.signal,
    });
    expect(await res.json()).toEqual([]);
    const [row] = await db.select().from(jobs);
    expect(row?.status).toBe("queued");
  });
});
