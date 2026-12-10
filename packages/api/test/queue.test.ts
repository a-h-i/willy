import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { jobs } from "../src/db/schema";
import {
  claimLeases,
  complete,
  enqueue,
  extendLeases,
  fail,
  JobValidationError,
  reapExpired,
  release,
} from "../src/jobs/queue";
import { closeSession } from "../src/workers/sessions";
import { createWorkerToken, revokeWorker } from "../src/workers/tokens";
import { claimFor, resetDb, sessionFor, testDb } from "./helpers";

let db: Db;
let w1: string;
let w2: string;
let t: Date;

const at = () => ({ now: t });
const advance = (seconds: number) => {
  t = new Date(t.getTime() + seconds * 1000);
};
const noop = async () => {};

async function jobRow(id: string) {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (!row) throw new Error(`job ${id} not found`);
  return row;
}

async function claimOne(workerId: string, capabilities = ["job:ping"]) {
  const [job] = await claimFor(db, workerId, capabilities, 1, 60, at());
  if (!job) throw new Error("expected a claimable job");
  return job;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  t = new Date("2026-12-01T10:00:00Z");
  w1 = (await createWorkerToken(db, "w1")).id;
  w2 = (await createWorkerToken(db, "w2")).id;
});

describe("job queue", () => {
  test("two concurrent claims never get the same job", async () => {
    for (let i = 0; i < 5; i++) await enqueue(db, "ping", { message: String(i) }, at());
    const [a, b] = await Promise.all([
      claimFor(db, w1, ["job:ping"], 5, 60, at()),
      claimFor(db, w2, ["job:ping"], 5, 60, at()),
    ]);
    const ids = [...a, ...b].map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(5);
  });

  test("claimed job carries its payload, lease and first attempt", async () => {
    const { id } = await enqueue(db, "ping", { message: "hi" }, at());
    const job = await claimOne(w1);
    expect(job).toMatchObject({
      id,
      type: "ping",
      payload: { message: "hi" },
      attempt: 1,
      leaseExpiresAt: "2026-12-01T10:01:00.000Z",
    });
    expect(await claimFor(db, w2, ["job:ping"], 5, 60, at())).toEqual([]);
  });

  test("jobs needing capabilities go only to workers offering them", async () => {
    await enqueue(db, "ping", { message: "x" }, { ...at(), requires: ["tool:dnsx:1.0"] });
    expect(await claimFor(db, w1, ["job:ping"], 5, 60, at())).toEqual([]);
    const got = await claimFor(db, w1, ["job:ping", "tool:dnsx:1.0"], 5, 60, at());
    expect(got).toHaveLength(1);
  });

  test("a requirement matches only the exact capability, not a longer one it prefixes", async () => {
    await enqueue(db, "ping", { message: "x" }, { ...at(), requires: ["llm:ollama"] });
    expect(await claimFor(db, w1, ["job:ping", "llm:ollama:qwen3:8b"], 5, 60, at())).toEqual([]);
    expect(await claimFor(db, w1, ["job:ping", "llm:ollama"], 5, 60, at())).toHaveLength(1);
  });

  test("job is not claimable before its run_after", async () => {
    await enqueue(
      db,
      "ping",
      { message: "later" },
      { now: t, runAfter: new Date(t.getTime() + 30_000) },
    );
    expect(await claimFor(db, w1, ["job:ping"], 5, 60, at())).toEqual([]);
    advance(30);
    expect(await claimFor(db, w1, ["job:ping"], 5, 60, at())).toHaveLength(1);
  });

  test("idempotency key returns the existing job", async () => {
    const first = await enqueue(db, "ping", { message: "a" }, { now: t, idempotencyKey: "k" });
    const second = await enqueue(db, "ping", { message: "b" }, { now: t, idempotencyKey: "k" });
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
  });

  test("idempotency key is reusable once the job is done", async () => {
    const first = await enqueue(db, "ping", { message: "a" }, { now: t, idempotencyKey: "k" });
    const job = await claimOne(w1);
    expect(
      await complete(db, first.id, job.leaseToken, { echoed: "a", at: "now" }, noop, at()),
    ).toBe("ok");
    const again = await enqueue(db, "ping", { message: "b" }, { now: t, idempotencyKey: "k" });
    expect(again.created).toBe(true);
    expect(again.id).not.toBe(first.id);
    const leased = await enqueue(db, "ping", { message: "c" }, { now: t, idempotencyKey: "k" });
    expect(leased).toEqual({ id: again.id, created: false });
  });

  test("concurrent enqueues with one key create a single job", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        enqueue(db, "ping", { message: "a" }, { now: t, idempotencyKey: "k" }),
      ),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
  });

  test("expired lease is requeued and retried", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    await claimOne(w1);
    advance(61);
    expect(await reapExpired(db, at())).toEqual([
      { id, type: "ping", failed: false, error: "lease expired" },
    ]);
    expect(await jobRow(id)).toMatchObject({ status: "queued", lastError: "lease expired" });
    expect(await claimFor(db, w2, ["job:ping"], 5, 60, at())).toEqual([]);
    advance(20);
    const retried = await claimOne(w2);
    expect(retried).toMatchObject({ id, attempt: 2 });
  });

  test("extending a session's leases keeps each lease while it is held", async () => {
    await enqueue(db, "ping", { message: "x" }, at());
    const session = await sessionFor(db, w1, ["job:ping"], at());
    const [job] = await claimLeases(db, session, ["job:ping"], [], 1, 60, at());
    if (!job) throw new Error("expected a claimable job");
    advance(50);
    expect(await extendLeases(db, session.id, 60, t)).toEqual([
      { jobId: job.id, leaseToken: job.leaseToken },
    ]);
    advance(50);
    expect(await reapExpired(db, at())).toEqual([]);
    advance(11);
    expect(await extendLeases(db, session.id, 60, t)).toEqual([]);
  });

  test("a claim for an ended session leases nothing", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const closed = await sessionFor(db, w1, ["job:ping"], at());
    expect(await closeSession(db, w1, closed.id, t)).toBe("closed");
    const expired = await sessionFor(db, w1, ["job:ping"], {
      now: new Date(t.getTime() - 120_000),
    });
    const revoked = await sessionFor(db, w2, ["job:ping"], at());
    await revokeWorker(db, w2, t);
    for (const session of [closed, expired, revoked]) {
      expect(await claimLeases(db, session, ["job:ping"], [], 5, 60, at())).toEqual([]);
    }
    expect((await jobRow(id)).status).toBe("queued");
  });

  test("result after the lease expired is lost even before reaping", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const job = await claimOne(w1);
    advance(60);
    let applied = 0;
    const apply = async () => {
      applied++;
    };
    expect(await complete(db, id, job.leaseToken, { echoed: "x", at: "now" }, apply, at())).toBe(
      "lost",
    );
    expect(applied).toBe(0);
    expect((await jobRow(id)).status).toBe("leased");
  });

  test("stale lease result is rejected", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const first = await claimOne(w1);
    advance(61);
    await reapExpired(db, at());
    advance(20);
    const second = await claimOne(w2);
    const result = { echoed: "x", at: "now" };
    const appliedTo: string[] = [];
    const apply = async (_tx: unknown, job: { id: string }) => {
      appliedTo.push(job.id);
    };
    expect(await complete(db, id, first.leaseToken, result, apply, at())).toBe("lost");
    expect(await complete(db, id, second.leaseToken, result, apply, at())).toBe("ok");
    expect(appliedTo).toEqual([id]);
    expect(await jobRow(id)).toMatchObject({ status: "done", result, leaseToken: null });
  });

  test("applier failure rolls back the completion", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const job = await claimOne(w1);
    const boom = async () => {
      throw new Error("apply failed");
    };
    await expect(
      complete(db, id, job.leaseToken, { echoed: "x", at: "now" }, boom, at()),
    ).rejects.toThrow("apply failed");
    expect(await jobRow(id)).toMatchObject({ status: "leased", result: null });
  });

  test("failed attempt is retried after backoff", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const job = await claimOne(w1);
    expect(await fail(db, id, job.leaseToken, "boom", at())).toEqual({
      id,
      type: "ping",
      failed: false,
      error: "boom",
    });
    const row = await jobRow(id);
    expect(row).toMatchObject({ status: "queued", lastError: "boom", leaseToken: null });
    expect(row.runAfter.toISOString()).toBe("2026-12-01T10:00:20.000Z");
    expect(await fail(db, id, job.leaseToken, "again", at())).toBe("lost");
  });

  test("a released job is queued again with its attempt given back", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const job = await claimOne(w1);
    expect(await release(db, id, job.leaseToken, "search:tavily quota exhausted", at())).toEqual({
      id,
      type: "ping",
    });
    const row = await jobRow(id);
    expect(row).toMatchObject({
      status: "queued",
      attempts: 0,
      leaseToken: null,
      leaseExpiresAt: null,
      leasedBySession: null,
      lastError: "released: search:tavily quota exhausted",
    });
    expect(row.runAfter.getTime()).toBe(t.getTime() + 30_000);
  });

  test("a released job is not claimable for 30 seconds, then is, as attempt 1", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const job = await claimOne(w1);
    await release(db, id, job.leaseToken, "quota", at());
    advance(29);
    expect(await claimFor(db, w1, ["job:ping"], 5, 60, at())).toEqual([]);
    advance(1);
    expect(await claimOne(w1)).toMatchObject({ id, attempt: 1 });
  });

  test("a job released five times never fails", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    for (let i = 0; i < 6; i++) {
      const job = await claimOne(w1);
      expect(await release(db, id, job.leaseToken, "quota", at())).toEqual({ id, type: "ping" });
      advance(30);
    }
    expect(await jobRow(id)).toMatchObject({ status: "queued", attempts: 0, maxAttempts: 5 });
  });

  test("release with a stale lease token is lost and changes nothing", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const first = await claimOne(w1);
    advance(61);
    await reapExpired(db, at());
    advance(20);
    await claimOne(w2);
    const before = await jobRow(id);
    expect(await release(db, id, first.leaseToken, "quota", at())).toBe("lost");
    expect(await jobRow(id)).toEqual(before);
  });

  test("release after the lease expired is lost", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const job = await claimOne(w1);
    advance(60);
    expect(await release(db, id, job.leaseToken, "quota", at())).toBe("lost");
    expect(await jobRow(id)).toMatchObject({ status: "leased", attempts: 1 });
  });

  test("release by another session is lost", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const holder = await sessionFor(db, w1, ["job:ping"], at());
    const [job] = await claimLeases(db, holder, ["job:ping"], [], 1, 60, at());
    if (!job) throw new Error("expected a claimable job");
    const other = await sessionFor(db, w1, ["job:ping"], at());
    const guard = { ...at(), sessionId: other.id };
    expect(await release(db, id, job.leaseToken, "quota", guard)).toBe("lost");
    expect(await complete(db, id, job.leaseToken, { echoed: "x", at: "now" }, noop, guard)).toBe(
      "lost",
    );
    expect(await fail(db, id, job.leaseToken, "boom", guard)).toBe("lost");
    expect(await jobRow(id)).toMatchObject({
      status: "leased",
      attempts: 1,
      leasedBySession: holder.id,
    });
  });

  test("max attempts ends in failed with last error", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    for (let i = 1; i <= 5; i++) {
      const job = await claimOne(w1);
      expect(job.attempt).toBe(i);
      expect(await fail(db, id, job.leaseToken, `boom ${i}`, at())).toMatchObject({
        failed: i === 5,
      });
      advance(600);
    }
    expect(await jobRow(id)).toMatchObject({ status: "failed", attempts: 5, lastError: "boom 5" });
    expect(await claimFor(db, w1, ["job:ping"], 5, 60, at())).toEqual([]);
  });

  test("invalid result fails the attempt", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const job = await claimOne(w1);
    const outcome = await complete(db, id, job.leaseToken, { echoed: 1 }, noop, at());
    expect(outcome).toMatchObject({ invalid: { id, type: "ping", failed: false } });
    const row = await jobRow(id);
    expect(row.status).toBe("queued");
    expect(row.lastError).toContain("echoed");
  });

  test("a result is validated after NUL characters are stripped", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const job = await claimOne(w1);
    const echoed = `${"a".repeat(100)}\u0000${"a".repeat(100)}`;
    expect(await complete(db, id, job.leaseToken, { echoed, at: "now" }, noop, at())).toBe("ok");
    expect((await jobRow(id)).result).toEqual({ echoed: "a".repeat(200), at: "now" });
  });

  test("a claim for one job leases exactly one, the highest priority", async () => {
    const low = await enqueue(db, "ping", { message: "low" }, { ...at(), priority: 0 });
    const high = await enqueue(db, "ping", { message: "high" }, { ...at(), priority: 50 });

    const claimed = await claimFor(db, w1, ["job:ping"], 1, 60, at());

    expect(claimed.map((j) => j.id)).toEqual([high.id]);
    expect((await jobRow(low.id)).status).toBe("queued");
  });

  test("a higher-priority due job is claimed before an older lower one", async () => {
    const low = await enqueue(db, "ping", { message: "low" }, at());
    advance(10);
    const high = await enqueue(db, "ping", { message: "high" }, { ...at(), priority: 5 });
    const claimed = await claimFor(db, w1, ["job:ping"], 5, 60, at());
    expect(claimed.map((j) => j.id)).toEqual([high.id, low.id]);
  });

  test("a job not yet due is not claimed whatever its priority", async () => {
    const later = new Date(t.getTime() + 60_000);
    await enqueue(db, "ping", { message: "later" }, { ...at(), runAfter: later, priority: 1000 });
    const due = await enqueue(db, "ping", { message: "now" }, at());
    const claimed = await claimFor(db, w1, ["job:ping"], 5, 60, at());
    expect(claimed.map((j) => j.id)).toEqual([due.id]);
  });

  test("re-enqueue of a queued job raises its priority but never lowers it", async () => {
    const opts = (priority: number) => ({ ...at(), idempotencyKey: "k", priority });
    const { id } = await enqueue(db, "ping", { message: "a" }, opts(10));
    await enqueue(db, "ping", { message: "b" }, opts(50));
    expect(await jobRow(id)).toMatchObject({ priority: 50, payload: { message: "b" } });
    await enqueue(db, "ping", { message: "c" }, opts(20));
    expect(await jobRow(id)).toMatchObject({ priority: 50, payload: { message: "c" } });
  });

  test("re-enqueue of a queued job replaces its requires", async () => {
    const opts = (model: string) => ({ ...at(), idempotencyKey: "k", requires: [model] });
    const { id } = await enqueue(db, "ping", { message: "a" }, opts("llm:ollama:qwen3:8b"));
    await enqueue(db, "ping", { message: "b" }, opts("llm:ollama:qwen3:32b"));
    expect((await jobRow(id)).requires).toEqual(["job:ping", "llm:ollama:qwen3:32b"]);
  });

  test("expedited re-enqueue makes a backed-off job due now; plain re-enqueue keeps its backoff", async () => {
    const { id } = await enqueue(db, "ping", { message: "a" }, { ...at(), idempotencyKey: "k" });
    const job = await claimOne(w1);
    expect(await fail(db, id, job.leaseToken, "boom", at())).toMatchObject({ id });
    const backedOff = (await jobRow(id)).runAfter;
    expect(backedOff.getTime()).toBeGreaterThan(t.getTime());

    await enqueue(db, "ping", { message: "b" }, { ...at(), idempotencyKey: "k" });
    expect((await jobRow(id)).runAfter).toEqual(backedOff);
    expect(await claimFor(db, w1, ["job:ping"], 5, 60, at())).toEqual([]);

    await enqueue(db, "ping", { message: "c" }, { ...at(), idempotencyKey: "k", expedite: true });
    expect((await jobRow(id)).runAfter).toEqual(t);
    expect((await claimFor(db, w1, ["job:ping"], 5, 60, at())).map((j) => j.id)).toEqual([id]);
  });

  test("extra requires gate the claim", async () => {
    const requires = ["llm:ollama:qwen3:32b"];
    const { id } = await enqueue(db, "ping", { message: "fit" }, { ...at(), requires });
    expect(await claimFor(db, w1, ["job:ping", "llm:ollama:qwen3:8b"], 5, 60, at())).toEqual([]);
    const claimed = await claimFor(db, w2, ["job:ping", "llm:ollama:qwen3:32b"], 5, 60, at());
    expect(claimed.map((j) => j.id)).toEqual([id]);
  });

  test("a fractional or out-of-range priority is refused at enqueue", async () => {
    for (const priority of [1.5, 2_000_000, Number.NaN]) {
      await expect(
        enqueue(db, "ping", { message: "x" }, { ...at(), priority }),
      ).rejects.toBeInstanceOf(JobValidationError);
    }
  });

  test("an invalid extra capability is refused at enqueue", async () => {
    await expect(
      enqueue(db, "ping", { message: "x" }, { ...at(), requires: ["Not Valid"] }),
    ).rejects.toBeInstanceOf(JobValidationError);
  });

  test("payload not matching the schema is refused at enqueue", async () => {
    await expect(enqueue(db, "ping", {})).rejects.toBeInstanceOf(JobValidationError);
    await expect(enqueue(db, "no_such_job", {})).rejects.toBeInstanceOf(JobValidationError);
  });
});

const A = "llm:ollama:qwen3:8b";
const B = "llm:openai:gpt-5";
const RUN = "00000000-0000-4000-8000-000000000001";

const toolStep = (tool: string) => ({
  runId: RUN,
  nodeId: "n1",
  call: { kind: "tool", tool, input: {} },
});

const llmStep = (connectors: string[]) => ({
  runId: RUN,
  nodeId: "n1",
  call: {
    kind: "llm",
    connectors,
    system: "s",
    prompt: "p",
    outputSchema: { type: "object" },
    findingMap: [{ kind: "fact", value: "/v", url: "/u" }],
  },
});

describe("step jobs", () => {
  async function claimWith(workerId: string, want: string[], with_: string[]) {
    const session = await sessionFor(db, workerId, [...want, ...with_], at());
    return claimLeases(db, session, want, with_, 5, 60, at());
  }

  test("a tool step is leased only by a session that wants its tool", async () => {
    const { id } = await enqueue(db, "step", toolStep("x"), at());
    expect(await claimWith(w1, ["net"], ["tool:x"])).toEqual([]);
    const [job] = await claimWith(w2, ["tool:x"], []);
    expect(job?.id).toBe(id);
    expect(job && "connector" in job).toBe(false);
    expect(await jobRow(id)).toMatchObject({
      requires: ["tool:x"],
      requiresAny: [],
      connector: null,
    });
  });

  test("an LLM step waits while its first offered connector is only supported", async () => {
    const { id } = await enqueue(db, "step", llmStep([A, B]), at());
    expect(await claimWith(w1, [B], [A])).toEqual([]);
    expect((await jobRow(id)).status).toBe("queued");
  });

  test("an LLM step is leased with the first connector the claim offers, when wanted", async () => {
    const { id } = await enqueue(db, "step", llmStep([A, B]), at());
    const [job] = await claimWith(w1, [A], [B]);
    expect(job).toMatchObject({ id, connector: A });
    expect(await jobRow(id)).toMatchObject({ status: "leased", connector: A });
  });

  test("an LLM step falls to a later connector when the earlier one is not offered", async () => {
    const { id } = await enqueue(db, "step", llmStep([A, B]), at());
    const [job] = await claimWith(w1, [B], []);
    expect(job).toMatchObject({ id, connector: B });
    expect((await jobRow(id)).connector).toBe(B);
  });

  test("a step's connector is cleared when it goes back to the queue and kept when it fails for good", async () => {
    const failed = await enqueue(db, "step", llmStep([A]), at());
    const released = await enqueue(db, "step", llmStep([A]), at());
    const ended = await enqueue(db, "step", llmStep([A]), at());
    const leases = await claimWith(w1, [A], []);
    const lease = (id: string) => leases.find((j) => j.id === id)?.leaseToken ?? "";
    await fail(db, failed.id, lease(failed.id), "boom", at());
    await release(db, released.id, lease(released.id), "busy", at());
    await fail(db, ended.id, lease(ended.id), "bad", { ...at(), final: true });
    expect(await jobRow(failed.id)).toMatchObject({ status: "queued", connector: null });
    expect(await jobRow(released.id)).toMatchObject({ status: "queued", connector: null });
    expect(await jobRow(ended.id)).toMatchObject({ status: "failed", connector: A });
  });

  test("steps leased in one claim each take their own connector", async () => {
    const first = await enqueue(db, "step", llmStep([A]), at());
    const second = await enqueue(db, "step", llmStep([B]), at());
    const got = await claimWith(w1, [A, B], []);
    expect(Object.fromEntries(got.map((j) => [j.id, j.connector]))).toEqual({
      [first.id]: A,
      [second.id]: B,
    });
  });

  test("re-enqueue of a queued step under one key replaces its connectors", async () => {
    const opts = { ...at(), idempotencyKey: "k" };
    const { id } = await enqueue(db, "step", llmStep([A, B]), opts);
    await enqueue(db, "step", llmStep([B]), opts);
    expect((await jobRow(id)).requiresAny).toEqual([B]);
  });

  test("a ping still requires job:ping and is leased without a connector", async () => {
    const { id } = await enqueue(db, "ping", { message: "hi" }, at());
    expect(await jobRow(id)).toMatchObject({ requires: ["job:ping"], requiresAny: [] });
    expect(await claimWith(w1, ["net"], ["job:ping"])).toEqual([]);
    const [job] = await claimWith(w2, ["job:ping"], []);
    expect(job?.id).toBe(id);
    expect(job && "connector" in job).toBe(false);
  });
});
