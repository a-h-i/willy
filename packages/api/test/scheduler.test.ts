import { beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, jobs, sources } from "../src/db/schema";
import { claim, enqueue } from "../src/jobs/queue";
import { SCHEDULER_LOCK_KEY, startScheduler, tick } from "../src/scheduler";
import { createWorkerToken } from "../src/workers/tokens";
import { resetDb, testDb } from "./helpers";

let db: Db;
const t = new Date("2026-06-01T12:00:00Z");
const DAY_MS = 86_400_000;
const quiet = { error: () => {}, warn: () => {} };

function at(offsetMs: number) {
  return new Date(t.getTime() + offsetMs);
}

async function createSource(name: string, overrides: Partial<typeof sources.$inferInsert> = {}) {
  const [row] = await db
    .insert(sources)
    .values({
      kind: "yc",
      name,
      config: {},
      filters: {
        maxTeamSize: 50,
        regionsInclude: [],
        regionsExclude: [],
        maxAgeDays: null,
        excludeStatuses: [],
      },
      enabled: true,
      intervalMinutes: 60,
      ...overrides,
    })
    .returning({ id: sources.id });
  if (!row) throw new Error("source not created");
  return row.id;
}

function sourceRuns() {
  return db.select().from(jobs).where(eq(jobs.type, "source_run"));
}

function dnsJobDomains() {
  return db
    .select({ domain: sql<string>`${jobs.payload}->>'domain'` })
    .from(jobs)
    .where(eq(jobs.type, "enrich_dns"));
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("tick", () => {
  test("due enabled source is queued once", async () => {
    const neverRun = await createSource("never-run");
    const overdue = await createSource("overdue", { lastRunAt: at(-60 * 60_000) });

    expect((await tick(db, t, quiet)).sourcesQueued).toBe(2);
    expect((await tick(db, at(30_000), quiet)).sourcesQueued).toBe(0);

    const runs = await sourceRuns();
    expect(runs.map((r) => r.idempotencyKey).sort()).toEqual(
      [`source:${neverRun}`, `source:${overdue}`].sort(),
    );
    expect(runs.find((r) => r.idempotencyKey === `source:${neverRun}`)?.payload).toEqual({
      sourceId: neverRun,
      kind: "yc",
      config: {},
    });
  });

  test("disabled or not-yet-due source is not queued", async () => {
    await createSource("disabled", { enabled: false });
    await createSource("recent", { lastRunAt: at(-59 * 60_000) });

    expect((await tick(db, t, quiet)).sourcesQueued).toBe(0);
    expect(await sourceRuns()).toHaveLength(0);
  });

  test("a source with an invalid config is skipped and the rest still run", async () => {
    const broken = await createSource("broken", { kind: "list", config: {} as never });
    const good = await createSource("good");
    const warnings: string[] = [];

    const result = await tick(db, t, { ...quiet, warn: (m: string) => warnings.push(m) });

    expect(result.sourcesQueued).toBe(1);
    expect((await sourceRuns()).map((r) => r.idempotencyKey)).toEqual([`source:${good}`]);
    expect(warnings.join()).toContain(broken);
  });

  test("a source whose run failed waits its interval", async () => {
    const id = await createSource("flaky");
    expect((await tick(db, t, quiet)).sourcesQueued).toBe(1);
    await db
      .update(jobs)
      .set({ status: "failed" })
      .where(eq(jobs.idempotencyKey, `source:${id}`));

    expect((await tick(db, at(59 * 60_000), quiet)).sourcesQueued).toBe(0);
    expect((await tick(db, at(60 * 60_000), quiet)).sourcesQueued).toBe(1);
  });

  test("expired leases are reaped", async () => {
    const { id } = await enqueue(db, "ping", { message: "hi" }, { now: t });
    await claim(db, (await createWorkerToken(db, "w1")).id, ["job:ping"], 1, 60, { now: t });

    expect((await tick(db, at(30_000), quiet)).reaped).toBe(0);
    expect((await tick(db, at(61_000), quiet)).reaped).toBe(1);

    const [job] = await db.select().from(jobs).where(eq(jobs.id, id));
    expect(job?.status).toBe("queued");
    expect(job?.lastError).toBe("lease expired");
  });

  test("stale companies are refreshed once per day, at most 50", async () => {
    const stale = Array.from({ length: 55 }, (_, i) => ({
      domain: `stale${i}.example`,
      name: `Stale ${i}`,
      firstSeenAt: at(-100 * DAY_MS),
      lastEnrichedAt: at(-(31 * DAY_MS + i * 60_000)),
    }));
    await db.insert(companies).values([
      ...stale,
      {
        domain: "fresh.example",
        name: "Fresh",
        firstSeenAt: at(-100 * DAY_MS),
        lastEnrichedAt: at(-29 * DAY_MS),
      },
      {
        domain: "requested.example",
        name: "Requested",
        firstSeenAt: at(-100 * DAY_MS),
        lastEnrichedAt: at(-60 * DAY_MS),
        enrichRequestedAt: at(-DAY_MS),
      },
      { domain: "never.example", name: "Never", firstSeenAt: at(-40 * DAY_MS) },
    ]);

    expect((await tick(db, t, quiet)).refreshed).toBe(50);
    const oldest50 = ["never.example", ...stale.slice(6).map((c) => c.domain)];
    expect((await dnsJobDomains()).map((j) => j.domain).sort()).toEqual(oldest50.sort());
    expect((await tick(db, at(60 * 60_000), quiet)).refreshed).toBe(0);

    expect((await tick(db, at(DAY_MS), quiet)).refreshed).toBe(6);
    const refreshed = await db
      .select({ domain: companies.domain })
      .from(companies)
      .where(
        and(
          inArray(companies.domain, ["fresh.example", "requested.example"]),
          sql`${companies.enrichRequestedAt} >= ${t.toISOString()}::timestamptz`,
        ),
      );
    expect(refreshed).toHaveLength(0);
  });

  test("a tick skips while another connection holds the lock", async () => {
    await createSource("due");
    await enqueue(db, "ping", { message: "hi" }, { now: at(-DAY_MS) });
    await claim(db, (await createWorkerToken(db, "w1")).id, ["job:ping"], 1, 60, {
      now: at(-DAY_MS),
    });
    await db
      .insert(companies)
      .values({ domain: "old.example", name: "Old", firstSeenAt: at(-40 * DAY_MS) });

    const skipped = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${SCHEDULER_LOCK_KEY}::bigint)`);
      return tick(db, t, quiet);
    });

    expect(skipped).toEqual({ sourcesQueued: 0, reaped: 0, refreshed: 0 });
    expect(await tick(db, t, quiet)).toEqual({ sourcesQueued: 1, reaped: 1, refreshed: 1 });
  });
});

describe("startScheduler", () => {
  test("a failing tick is logged and the next tick still runs", async () => {
    await createSource("due");
    const errors: unknown[] = [];
    let calls = 0;
    const scheduler = startScheduler(db, {
      intervalMs: 5,
      logger: { ...quiet, error: (...args: unknown[]) => errors.push(args) },
      now: () => {
        calls++;
        if (calls === 1) throw new Error("clock broke");
        return t;
      },
    });
    try {
      for (let i = 0; i < 200 && (await sourceRuns()).length === 0; i++) await Bun.sleep(5);
    } finally {
      scheduler.stop();
      await Bun.sleep(50);
    }

    expect(errors).toHaveLength(1);
    expect(await sourceRuns()).toHaveLength(1);
  });
});
