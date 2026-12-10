import { beforeEach, describe, expect, test } from "bun:test";
import { silentLogger } from "@willy/shared/log";
import { asc, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { attachments, issues, jobs, sessions, users, workerSessions } from "../src/db/schema";
import { objectKey } from "../src/entries/attachments";
import { issueRecorder } from "../src/issues/record";
import { enqueue } from "../src/jobs/queue";
import { runSweeps, SCHEDULER_LOCK_KEY, startScheduler, tick } from "../src/scheduler";
import { openSession } from "../src/workers/sessions";
import { createWorkerToken } from "../src/workers/tokens";
import { captureLogs, claimFor, IDENTIFY, resetDb, seedUser, testDb } from "./helpers";
import { type MemoryStore, memoryStore } from "./memory-store";

let db: Db;
const t = new Date("2026-06-01T12:00:00Z");
const DAY_MS = 86_400_000;

function at(offsetMs: number) {
  return new Date(t.getTime() + offsetMs);
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("tick", () => {
  test("expired leases are reaped", async () => {
    const { id } = await enqueue(db, "ping", { message: "hi" }, { now: t });
    await claimFor(db, (await createWorkerToken(db, "w1")).id, ["job:ping"], 1, 60, { now: t });

    expect((await tick(db, at(30_000))).reaped).toBe(0);
    expect((await tick(db, at(61_000))).reaped).toBe(1);

    const [job] = await db.select().from(jobs).where(eq(jobs.id, id));
    expect(job?.status).toBe("queued");
    expect(job?.lastError).toBe("lease expired");
  });

  test("the tick marks a session past expires_at ended as expired", async () => {
    const { id } = await createWorkerToken(db, "w1");
    const stale = await openSession(db, id, IDENTIFY, at(-121_000));
    const live = await openSession(db, id, IDENTIFY, at(-60_000));
    if (stale === "revoked" || live === "revoked") throw new Error("session not opened");

    expect(await tick(db, t)).toMatchObject({
      sessionsExpired: 1,
      sessionsPruned: 0,
    });

    const rows = await db
      .select({ id: workerSessions.id, endReason: workerSessions.endReason })
      .from(workerSessions)
      .where(isNotNull(workerSessions.endedAt));
    expect(rows).toEqual([{ id: stale.id, endReason: "expired" }]);
  });

  test("the tick deletes sessions ended over a day ago and keeps one ended 23 hours ago", async () => {
    const { id } = await createWorkerToken(db, "w1");
    const ended = async (agoMs: number) => {
      const opened = await openSession(db, id, IDENTIFY, at(-agoMs - 1_000));
      if (opened === "revoked") throw new Error("session not opened");
      await db
        .update(workerSessions)
        .set({ endedAt: at(-agoMs), endReason: "closed" })
        .where(eq(workerSessions.id, opened.id));
      return opened.id;
    };
    await ended(25 * 60 * 60_000);
    const recent = await ended(23 * 60 * 60_000);

    expect(await tick(db, t)).toMatchObject({
      sessionsExpired: 0,
      sessionsPruned: 1,
    });

    const kept = await db.select({ id: workerSessions.id }).from(workerSessions);
    expect(kept).toEqual([{ id: recent }]);
  });

  test("a tick skips while another connection holds the lock", async () => {
    await enqueue(db, "ping", { message: "hi" }, { now: at(-DAY_MS) });
    await claimFor(db, (await createWorkerToken(db, "w1")).id, ["job:ping"], 1, 60, {
      now: at(-DAY_MS),
    });

    const skipped = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${SCHEDULER_LOCK_KEY}::bigint)`);
      return tick(db, t);
    });

    expect(skipped).toMatchObject({ reaped: 0, expired: [] });
    expect(await tick(db, t)).toMatchObject({ reaped: 1 });
  });
});

/** A deleting attachment past its upload window whose object is in `store`. */
async function deletedAttachment(store: MemoryStore): Promise<string> {
  const { id: uploadedBy } = await seedUser(db);
  const id = crypto.randomUUID();
  const companyId = crypto.randomUUID();
  const created = at(-DAY_MS);
  await db.insert(attachments).values({
    id,
    companyId,
    uploadedBy,
    objectKey: objectKey(companyId, id),
    filename: "deck.pdf",
    contentType: "application/pdf",
    sizeBytes: 10,
    createdAt: created,
    deletedAt: created,
  });
  store.put(objectKey(companyId, id), 10);
  return id;
}

const attachmentIds = async () =>
  (await db.select({ id: attachments.id }).from(attachments)).map((r) => r.id);

describe("runSweeps", () => {
  test("the sweeps end by purging deleted attachments when a store is given", async () => {
    const store = memoryStore();
    const id = await deletedAttachment(store);

    expect((await runSweeps(db, t)).attachmentsDeleted).toBe(0);
    expect(await attachmentIds()).toEqual([id]);

    expect((await runSweeps(db, t, undefined, { storage: store })).attachmentsDeleted).toBe(1);
    expect(await attachmentIds()).toEqual([]);
    expect(store.keys()).toEqual([]);
  });

  test("the sweeps end by resolving issues quiet for 14 days", async () => {
    await issueRecorder(db, silentLogger, () => at(-15 * DAY_MS)).record({
      level: "error",
      source: "api",
      kind: "http",
      message: "boom",
    });

    const swept = await runSweeps(db, t);

    expect(swept).toMatchObject({ issuesResolved: 1, issuesDeleted: 0 });
    expect(await db.select({ resolvedAt: issues.resolvedAt }).from(issues)).toEqual([
      { resolvedAt: t },
    ]);
  });

  test("expired sessions are deleted by the sweep and live ones stay", async () => {
    const [user] = await db
      .insert(users)
      .values({
        name: "Linda Loman",
        email: "linda@loman.example",
        passwordHash: "x",
        createdAt: t,
      })
      .returning({ id: users.id });
    if (!user) throw new Error("user not created");
    const session = (tokenHash: string, expiresAt: Date) => ({
      tokenHash,
      userId: user.id,
      createdAt: at(-DAY_MS),
      lastSeenAt: at(-DAY_MS),
      expiresAt,
    });
    await db
      .insert(sessions)
      .values([session("expired", at(-1)), session("at-now", t), session("live", at(1))]);

    const swept = await runSweeps(db, t);

    expect(swept.sessionsDeleted).toBe(2);
    expect(await db.select({ tokenHash: sessions.tokenHash }).from(sessions)).toEqual([
      { tokenHash: "live" },
    ]);
  });
});

describe("startScheduler", () => {
  test("a tick's sweeps purge deleted attachments from the store", async () => {
    const store = memoryStore();
    await deletedAttachment(store);
    const scheduler = startScheduler(db, {
      intervalMs: 60_000,
      logger: silentLogger,
      now: () => t,
      storage: store,
    });
    try {
      for (let i = 0; i < 200 && (await attachmentIds()).length > 0; i++) await Bun.sleep(5);
    } finally {
      scheduler.stop();
      await Bun.sleep(50);
    }

    expect(await attachmentIds()).toEqual([]);
    expect(store.keys()).toEqual([]);
  });

  test("a failing tick is logged and recorded, and the next tick still runs", async () => {
    await enqueue(db, "ping", { message: "hi" }, { now: at(-DAY_MS) });
    await claimFor(db, (await createWorkerToken(db, "w1")).id, ["job:ping"], 1, 60, {
      now: at(-DAY_MS),
    });
    const queued = async () =>
      (await db.select().from(jobs).where(eq(jobs.status, "queued"))).length;
    const logs = captureLogs();
    let calls = 0;
    const scheduler = startScheduler(db, {
      intervalMs: 5,
      logger: silentLogger,
      issues: issueRecorder(db, logs.logger, () => t),
      now: () => {
        calls++;
        if (calls === 1) throw new Error("clock broke");
        return t;
      },
    });
    try {
      for (let i = 0; i < 200 && (await queued()) === 0; i++) await Bun.sleep(5);
    } finally {
      scheduler.stop();
      await Bun.sleep(50);
    }

    expect(logs.records().filter((r) => r.kind === "scheduler")).toMatchObject([
      { level: 50, msg: "clock broke" },
    ]);
    expect(await queued()).toBe(1);
    expect(await db.select().from(issues).where(eq(issues.kind, "scheduler"))).toMatchObject([
      { source: "api", kind: "scheduler", level: "error", lastMessage: "clock broke" },
    ]);
  });

  test("leases a tick reaped are recorded after it", async () => {
    const worker = (await createWorkerToken(db, "w1")).id;
    for (const message of ["a", "b"]) await enqueue(db, "ping", { message }, { now: at(-DAY_MS) });
    await claimFor(db, worker, ["job:ping"], 2, 60, { now: at(-DAY_MS) });
    const scheduler = startScheduler(db, {
      intervalMs: 60_000,
      logger: silentLogger,
      issues: issueRecorder(db, silentLogger, () => t),
      now: () => t,
    });
    try {
      for (let i = 0; i < 200 && (await db.select().from(issues)).length < 1; i++) {
        await Bun.sleep(5);
      }
    } finally {
      scheduler.stop();
      await Bun.sleep(50);
    }

    const recorded = await db.select().from(issues).orderBy(asc(issues.kind));
    expect(recorded).toMatchObject([
      { source: "job", kind: "ping", level: "warning", count: 2, lastMessage: "lease expired" },
    ]);
  });
});
