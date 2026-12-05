import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createLogger, silentLogger } from "@willy/shared/log";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, flowRuns, jobs } from "../src/db/schema";
import {
  claimLeases,
  complete,
  enqueue,
  enqueueOnce,
  extendLeases,
  fail,
  JobValidationError,
  reapExpired,
  release,
} from "../src/jobs/queue";
import { closeSession } from "../src/workers/sessions";
import { createWorkerToken, revokeWorker } from "../src/workers/tokens";
import { claimFor, heldTransaction, resetDb, sessionFor, testDb } from "./helpers";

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
    await enqueue(db, "enrich_dns", { domain: "acme.io" }, at());
    expect(await claimFor(db, w1, ["job:enrich_dns"], 5, 60, at())).toEqual([]);
    const got = await claimFor(db, w1, ["job:enrich_dns", "tool:dnsx:1.0"], 5, 60, at());
    expect(got).toHaveLength(1);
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
    const [job] = (await claimLeases(db, session, ["job:ping"], [], 1, 60, at())).jobs;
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
      expect((await claimLeases(db, session, ["job:ping"], [], 5, 60, at())).jobs).toEqual([]);
    }
    expect((await jobRow(id)).status).toBe("queued");
  });

  test("the cutover requeues a leased job with its attempt given back", async () => {
    const leased = await enqueue(db, "ping", { message: "leased" }, at());
    await claimOne(w1);
    const done = await enqueue(db, "ping", { message: "done" }, at());
    const job = await claimOne(w1);
    expect(
      await complete(db, done.id, job.leaseToken, { echoed: "done", at: "now" }, noop, at()),
    ).toBe("ok");
    const before = await jobRow(done.id);
    const text = await Bun.file(
      join(import.meta.dir, "../drizzle/0028_worker_protocol.sql"),
    ).text();
    const [requeue] = text.split("--> statement-breakpoint");
    await db.execute(sql.raw(requeue ?? ""));
    expect(await jobRow(leased.id)).toMatchObject({
      status: "queued",
      attempts: 0,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    expect(await jobRow(done.id)).toEqual(before);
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
    const [job] = (await claimLeases(db, holder, ["job:ping"], [], 1, 60, at())).jobs;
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

  test("only a worker offering cred:github claims enrich_github", async () => {
    const payload = { domain: "acme.example", name: "Acme", githubLinks: [] };
    const { id } = await enqueue(db, "enrich_github", payload, at());
    expect(await claimFor(db, w1, ["net", "job:enrich_github"], 5, 60, at())).toEqual([]);
    const claimed = await claimFor(
      db,
      w2,
      ["net", "cred:github", "job:enrich_github"],
      5,
      60,
      at(),
    );
    expect(claimed.map((j) => j.id)).toEqual([id]);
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
    const sourceId = "00000000-0000-4000-8000-000000000001";
    const { id } = await enqueue(db, "source_run", { sourceId, kind: "yc", config: {} }, at());
    const [job] = await claimFor(db, w1, ["net", "job:source_run"], 1, 60, at());
    if (!job) throw new Error("expected a claimable job");
    const name = `${"a".repeat(100)}\u0000${"a".repeat(100)}`;
    const candidate = { name, url: null, domain: null, sourceUrl: "https://s.example", facts: {} };
    expect(await complete(db, id, job.leaseToken, { candidates: [candidate] }, noop, at())).toBe(
      "ok",
    );
    const row = await jobRow(id);
    expect(row.result).toEqual({
      candidates: [{ ...candidate, name: "a".repeat(200), tenders: [] }],
    });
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

  test("enqueue refuses an llm_extract with no llm capability, and with two", async () => {
    const payload = {
      model: { provider: "ollama", model: "qwen3:32b", options: { temperature: 0, numCtx: 16384 } },
      prompt: { version: "facts-v1", system: "s", user: "u" },
      documents: [],
      schema: { type: "object" },
    };
    const refused = "llm_extract needs exactly one llm capability";
    for (const requires of [[], ["net"], ["llm:ollama:qwen3:32b", "llm:gemini"]]) {
      await expect(enqueue(db, "llm_extract", payload, { ...at(), requires })).rejects.toThrow(
        refused,
      );
      await expect(
        enqueueOnce(db, "llm_extract", payload, { ...at(), requires, idempotencyKey: "x" }),
      ).rejects.toBeInstanceOf(JobValidationError);
    }
    const { id } = await enqueue(db, "llm_extract", payload, {
      ...at(),
      requires: ["llm:ollama:qwen3:32b"],
    });
    expect((await jobRow(id)).requires.sort()).toEqual(["job:llm_extract", "llm:ollama:qwen3:32b"]);
  });

  test("a job queued with bare llm:gemini is claimed by a worker offering Gemini's models and bare llm:gemini", async () => {
    const payload = {
      model: {
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        options: { temperature: 0, numCtx: 16384 },
      },
      prompt: { version: "facts-v1", system: "s", user: "u" },
      documents: [],
      schema: { type: "object" },
    };
    const { id } = await enqueue(db, "llm_extract", payload, { ...at(), requires: ["llm:gemini"] });
    expect(await claimFor(db, w1, ["llm:ollama:m"], 1, 60, at())).toEqual([]);
    const claimed = await claimFor(
      db,
      w2,
      ["job:llm_extract", "llm:gemini", "llm:gemini:gemini-3.5-flash-lite"],
      1,
      60,
      at(),
    );
    expect(claimed.map((j) => j.id)).toEqual([id]);
  });

  test("payload not matching the schema is refused at enqueue", async () => {
    await expect(enqueue(db, "ping", {})).rejects.toBeInstanceOf(JobValidationError);
    await expect(enqueue(db, "no_such_job", {})).rejects.toBeInstanceOf(JobValidationError);
  });
});

describe("enqueueOnce", () => {
  const COMPANY = "00000000-0000-4000-8000-000000000001";

  test("creates a tagged job once while one with its key is active", async () => {
    const opts = {
      ...at(),
      idempotencyKey: "flow:wikidata:loman.example",
      flow: { node: "wikidata", companyId: COMPANY },
    };
    expect(await enqueueOnce(db, "wikidata_lookup", { domain: "loman.example" }, opts)).toBe(true);
    expect(await enqueueOnce(db, "wikidata_lookup", { domain: "other.example" }, opts)).toBe(false);

    const rows = await db.select().from(jobs);
    expect(rows).toEqual([
      expect.objectContaining({
        payload: { domain: "loman.example" },
        flowNode: "wikidata",
        companyId: COMPANY,
        createdAt: t,
        status: "queued",
      }),
    ]);
  });

  test("enqueueOnce does not wait on a row another transaction holds FOR UPDATE", async () => {
    const key = "flow:wikidata:loman.example";
    await enqueueOnce(
      db,
      "wikidata_lookup",
      { domain: "loman.example" },
      { ...at(), idempotencyKey: key },
    );
    const job = await claimOne(w1, ["net", "job:wikidata_lookup"]);
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT id FROM jobs WHERE id = ${job.id} FOR UPDATE`),
    );
    try {
      const created = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '1s'`);
        return enqueueOnce(
          tx,
          "wikidata_lookup",
          { domain: "loman.example" },
          {
            ...at(),
            idempotencyKey: key,
          },
        );
      });
      expect(created).toBe(false);
    } finally {
      held.release();
      await held.done;
    }
  });
});

describe("the check at claim", () => {
  /** Queues a step job the way a flow does, stamped with the clock; returns its id. */
  const queueStep = async (flow: { node: string; companyId: string }) => {
    expect(await enqueueOnce(db, "ping", { message: "x" }, { ...at(), flow })).toBe(true);
    const [row] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.companyId, flow.companyId));
    if (!row) throw new Error("step not queued");
    return row.id;
  };

  const claimChecked = async (
    needed: () => Promise<boolean>,
    logger = silentLogger,
    checks?: () => boolean,
  ) => {
    const session = await sessionFor(db, w1, ["job:ping"], at());
    return claimLeases(db, session, ["job:ping"], [], 5, 60, { ...at(), needed, checks, logger });
  };

  test("a job the check does not cover is handed out without asking it", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    let asked = 0;
    const claimed = await claimChecked(
      async () => {
        asked += 1;
        return false;
      },
      silentLogger,
      () => false,
    );
    expect(claimed.jobs.map((j) => j.id)).toEqual([id]);
    expect(claimed.skipped).toEqual([]);
    expect(asked).toBe(0);
  });

  test("a job nobody needs is done at claim without being handed out", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const claimed = await claimChecked(async () => false);
    expect(claimed.jobs).toEqual([]);
    expect(claimed.skipped).toEqual([{ id, type: "ping" }]);
    expect(await jobRow(id)).toMatchObject({
      status: "done",
      result: null,
      attempts: 1,
      leaseToken: null,
      leaseExpiresAt: null,
      leasedBySession: null,
    });
  });

  test("an error in the check is logged and the job is handed out", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const lines: string[] = [];
    const logger = createLogger({ service: "willy-api", write: (l) => lines.push(l) });
    const claimed = await claimChecked(async () => {
      throw new Error("check broke");
    }, logger);
    expect(claimed.jobs.map((j) => j.id)).toEqual([id]);
    expect(claimed.skipped).toEqual([]);
    expect((await jobRow(id)).status).toBe("leased");
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ level: 50, jobId: id, msg: "step check failed" }),
    ]);
  });

  test("the skip does not touch a job whose lease was lost in between", async () => {
    const { id } = await enqueue(db, "ping", { message: "x" }, at());
    const claimed = await claimChecked(async () => {
      await db
        .update(jobs)
        .set({ status: "queued", leaseToken: null, leaseExpiresAt: null, leasedBySession: null })
        .where(eq(jobs.id, id));
      return false;
    });
    expect(claimed).toMatchObject({ jobs: [], skipped: [] });
    expect(await jobRow(id)).toMatchObject({ status: "queued", attempts: 1, result: null });
  });

  test("a step whose company committed a new run the check did not see is handed out, even when that run began before the claim", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman Brothers" })
      .returning({ id: companies.id });
    if (!company) throw new Error("company not created");
    await db.insert(flowRuns).values({ companyId: company.id, startedAt: t });
    const flow = { node: "pages", companyId: company.id } as const;
    const id = await queueStep(flow);
    advance(1);
    const claimed = await claimChecked(async () => {
      await db
        .update(flowRuns)
        .set({ startedAt: new Date(t.getTime() - 500) })
        .where(eq(flowRuns.companyId, company.id));
      return false;
    });
    expect(claimed.jobs.map((j) => j.id)).toEqual([id]);
    expect(claimed.skipped).toEqual([]);
    expect(await jobRow(id)).toMatchObject({ status: "leased", attempts: 1 });
  });

  test("a step whose company starts its first run while the check runs is handed out", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman Brothers" })
      .returning({ id: companies.id });
    if (!company) throw new Error("company not created");
    const id = await queueStep({ node: "pages", companyId: company.id });
    advance(1);
    const claimed = await claimChecked(async () => {
      await db.insert(flowRuns).values({ companyId: company.id, startedAt: t });
      return false;
    });
    expect(claimed.jobs.map((j) => j.id)).toEqual([id]);
    expect(claimed.skipped).toEqual([]);
    expect(await jobRow(id)).toMatchObject({ status: "leased", attempts: 1 });
  });

  test("a step left over from a run that began before the claim is skipped", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman Brothers" })
      .returning({ id: companies.id });
    if (!company) throw new Error("company not created");
    await db.insert(flowRuns).values({ companyId: company.id, startedAt: t });
    const id = await queueStep({ node: "pages", companyId: company.id });
    await db
      .update(flowRuns)
      .set({ startedAt: new Date(t.getTime() + 500) })
      .where(eq(flowRuns.companyId, company.id));
    advance(1);
    const claimed = await claimChecked(async () => false);
    expect(claimed).toMatchObject({ jobs: [], skipped: [{ id, type: "ping" }] });
  });

  test("a step of the company's current run is skipped", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman Brothers" })
      .returning({ id: companies.id });
    if (!company) throw new Error("company not created");
    await db.insert(flowRuns).values({ companyId: company.id, startedAt: t });
    const flow = { node: "pages", companyId: company.id } as const;
    const id = await queueStep(flow);
    advance(1);
    const claimed = await claimChecked(async () => false);
    expect(claimed).toMatchObject({ jobs: [], skipped: [{ id, type: "ping" }] });
  });
});
