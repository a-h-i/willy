import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { EnrichStep, JobStatus, LeadStatus, Verdict } from "@willy/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companySources,
  jobs,
  leads,
  ruleResults,
  services,
  sourceRuns,
  sources,
} from "../src/db/schema";
import { putResult } from "../src/flows/results";
import { listPipelines } from "../src/pipelines/read";
import { factsDone } from "./facts-done";
import { ACTIVATED, insertFit, resetDb, testApp, testDb, webSearchOffered } from "./helpers";

let db: Db;
const now = new Date("2026-12-01T12:00:00.000Z");
const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const ago = (ms: number) => new Date(now.getTime() - ms);

async function source(name = "yc") {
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
    })
    .returning({ id: sources.id });
  if (!row) throw new Error("source not created");
  return row.id;
}

async function run(sourceId: string, startedAt: Date) {
  const [row] = await db
    .insert(sourceRuns)
    .values({ sourceId, startedAt, finishedAt: startedAt })
    .returning({ id: sourceRuns.id });
  if (!row) throw new Error("run not created");
  return row.id;
}

/** A company created by `runId`, with its lead. */
async function company(
  domain: string,
  runId: string | null,
  lead: { status?: LeadStatus; verdict?: Verdict; evaluated?: boolean; userActed?: boolean } = {},
) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: domain, firstSeenAt: ago(DAY_MS), sourceRunId: runId })
    .returning({ id: companies.id });
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({
    companyId: row.id,
    status: lead.status ?? "new",
    statusReason: lead.verdict ?? null,
    statusAt: ago(DAY_MS),
    rulesEvaluatedAt: lead.evaluated === false ? null : ago(DAY_MS),
    userActedAt: lead.userActed ? ago(DAY_MS) : null,
  });
  return row.id;
}

async function enrichJob(
  domain: string,
  step: EnrichStep,
  status: JobStatus,
  updatedAt: Date = ago(MIN_MS),
) {
  const [company] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.domain, domain));
  await db.insert(jobs).values({
    type: `enrich_${step}`,
    payload: { domain },
    status,
    maxAttempts: 3,
    idempotencyKey: `flow:enrich_${step}:${domain}`,
    flowNode: `enrich_${step}`,
    companyId: company?.id ?? null,
    createdAt: updatedAt,
    updatedAt,
  });
}

async function service(slug = "audit") {
  const [row] = await db
    .insert(services)
    .values({ slug, name: slug, pitch: "A pitch.", ...ACTIVATED })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

async function passes(companyId: string, serviceId: string) {
  await db.insert(ruleResults).values({
    companyId,
    serviceId,
    score: 40,
    passed: true,
    disqualified: false,
    matches: [],
    rulesUpdatedAt: ago(DAY_MS),
    evaluatedAt: ago(DAY_MS),
  });
}

async function fitted(companyId: string, serviceId: string, score = 30) {
  await insertFit(db, {
    companyId,
    serviceId,
    score,
    rationale: [],
    disqualifiers: [],
    citations: [],
    ruleScore: 40,
    model: "m",
    promptVersion: "qualify-v2",
  });
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("listPipelines", () => {
  test("a run's stages count admitted, enriching, settled, fitted and ready", async () => {
    const runId = await run(await source(), ago(30 * MIN_MS));
    const audit = await service();
    await company("biff.example", runId);
    await enrichJob("biff.example", "dns", "leased");
    await company("happy.example", runId, { evaluated: false });
    await enrichJob("happy.example", "http", "leased");
    const waiting = await company("charley.example", runId);
    await passes(waiting, audit);
    const below = await company("bernard.example", runId, { verdict: "below_cutoff" });
    await passes(below, audit);
    await fitted(below, audit, 10);
    const ready = await company("linda.example", runId, { status: "ready" });
    await passes(ready, audit);
    await fitted(ready, audit, 80);

    const page = await listPipelines(db, { state: "active", limit: 50 }, now);

    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      runId,
      source: "yc",
      startedAt: ago(30 * MIN_MS).toISOString(),
      stages: { admitted: 5, enriching: 2, settled: 3, fitted: 2, ready: 1 },
    });
  });

  test("a step queued for over an hour no longer counts as enriching", async () => {
    const runId = await run(await source(), ago(2 * 60 * MIN_MS));
    await company("stale.example", runId);
    await enrichJob("stale.example", "github", "queued", ago(61 * MIN_MS));
    await company("fresh.example", runId);
    await enrichJob("fresh.example", "github", "queued", ago(59 * MIN_MS));

    const page = await listPipelines(db, { state: "active", limit: 50 }, now);

    expect(page.items[0]?.stages).toMatchObject({ admitted: 2, enriching: 1, settled: 1 });
  });

  test("a run whose company waits on a facts step for over an hour reads as enriching, waiting for a worker", async () => {
    const runId = await run(await source(), ago(3 * 60 * MIN_MS));
    const held = await company("held.example", runId);
    await db.insert(jobs).values({
      type: "web_search",
      payload: { query: "held" },
      status: "queued",
      maxAttempts: 3,
      idempotencyKey: "flow:search:held.example",
      flowNode: "search",
      companyId: held,
      createdAt: ago(2 * 60 * MIN_MS),
      updatedAt: ago(2 * 60 * MIN_MS),
    });
    await enrichJob("other.example", "pages", "done", ago(5 * MIN_MS));
    await webSearchOffered(db, now);

    const page = await listPipelines(db, { state: "active", limit: 50 }, now);

    expect(page.items[0]?.stages).toMatchObject({ admitted: 1, enriching: 1, settled: 0 });
    expect(page.items[0]?.etaSeconds).toBeNull();
  });

  test("a run whose company has every core kind and a queued search step is not waiting for a worker", async () => {
    const runId = await run(await source(), ago(3 * 60 * MIN_MS));
    const found = await company("found.example", runId);
    const findings = [
      { kind: "team_size", value: { count: 40 } },
      { kind: "headquarters", value: { country: "US" } },
      { kind: "founded", value: { year: 1949 } },
    ];
    await factsDone(db, found, ago(2 * HOUR_MS));
    await db.transaction((tx) => putResult(tx, found, "site", { findings }, null, ago(HOUR_MS)));
    await db.insert(jobs).values({
      type: "web_search",
      payload: { query: "found" },
      status: "queued",
      maxAttempts: 3,
      idempotencyKey: "flow:search:found.example",
      flowNode: "search",
      companyId: found,
      createdAt: ago(2 * HOUR_MS),
      updatedAt: ago(2 * HOUR_MS),
    });
    await enrichJob("found.example", "dns", "leased");
    await enrichJob("other.example", "pages", "done", ago(5 * MIN_MS));

    const page = await listPipelines(db, { state: "active", limit: 50 }, now);

    expect(page.items[0]?.etaSeconds).not.toBeNull();
  });

  test("a run that created nothing is not listed", async () => {
    const src = await source();
    await run(src, ago(10 * MIN_MS));

    for (const state of ["active", "all"] as const) {
      const page = await listPipelines(db, { state, limit: 50 }, now);
      expect(page.items).toEqual([]);
    }
  });

  test("a finished run is listed only with state=all", async () => {
    const src = await source();
    const done = await run(src, ago(60 * MIN_MS));
    await company("done.example", done);
    const busy = await run(src, ago(10 * MIN_MS));
    await company("busy.example", busy);
    await enrichJob("busy.example", "dns", "leased");

    const active = await listPipelines(db, { state: "active", limit: 50 }, now);
    const all = await listPipelines(db, { state: "all", limit: 50 }, now);

    expect(active.items.map((p) => p.runId)).toEqual([busy]);
    expect(all.items.map((p) => p.runId)).toEqual([busy, done]);
    expect(all.items[1]?.stages).toEqual({
      admitted: 1,
      enriching: 0,
      settled: 1,
      fitted: 1,
      ready: 0,
    });
  });

  test("eta divides active jobs by the last 15 minutes' throughput and is null when nothing finished", async () => {
    const runId = await run(await source(), ago(20 * MIN_MS));
    for (const domain of ["one.example", "two.example", "three.example"]) {
      await company(domain, runId);
      await enrichJob(domain, "dns", "leased");
      await enrichJob(domain, "http", "queued");
    }

    const before = await listPipelines(db, { state: "active", limit: 50 }, now);
    expect(before.items[0]?.etaSeconds).toBeNull();

    for (const domain of ["a.example", "b.example", "c.example"]) {
      await enrichJob(domain, "pages", "done", ago(5 * MIN_MS));
    }
    await enrichJob("old.example", "pages", "done", ago(16 * MIN_MS));

    const after = await listPipelines(db, { state: "active", limit: 50 }, now);
    expect(after.items[0]?.etaSeconds).toBe(1800);
  });

  test("a lead that is not a prospect counts as fitted with an unfitted passing service", async () => {
    const runId = await run(await source(), ago(30 * MIN_MS));
    const audit = await service();
    const acted = await company("willy.example", runId, { status: "contacted", userActed: true });
    await passes(acted, audit);

    const active = await listPipelines(db, { state: "active", limit: 50 }, now);
    const all = await listPipelines(db, { state: "all", limit: 50 }, now);

    expect(active.items).toEqual([]);
    expect(active.totals.activeRuns).toBe(0);
    expect(all.items[0]?.stages).toMatchObject({ admitted: 1, fitted: 1 });
  });

  test("a prospect the user moved is not fitted while its passing service has no fit", async () => {
    const runId = await run(await source(), ago(30 * MIN_MS));
    const audit = await service();
    const moved = await company("linda.example", runId, { status: "ready", userActed: true });
    await passes(moved, audit);

    const all = await listPipelines(db, { state: "all", limit: 50 }, now);
    expect(all.items[0]?.stages).toMatchObject({ admitted: 1, fitted: 0 });
  });

  test("totals count fitting leads and active runs", async () => {
    const src = await source();
    const busy = await run(src, ago(10 * MIN_MS));
    await company("busy.example", busy);
    await enrichJob("busy.example", "dns", "leased");
    const waiting = await run(src, ago(20 * MIN_MS));
    const audit = await service();
    const id = await company("waiting.example", waiting);
    await passes(id, audit);
    const done = await run(src, ago(30 * MIN_MS));
    await company("done.example", done, { verdict: "no_service_passes" });
    await company("solo.example", null, { status: "ready" });

    const page = await listPipelines(db, { state: "active", limit: 1 }, now);

    expect(page.items).toHaveLength(1);
    expect(page.totals).toEqual({ fitting: 2, activeRuns: 2 });
  });
});

describe("GET /pipelines", () => {
  test("pipelines page by start time with a cursor", async () => {
    const { app, db: appDb } = await testApp({ now: () => now });
    db = appDb;
    const src = await source();
    const started = [10, 20, 30].map((m) => ago(m * MIN_MS + 123));
    const ids: string[] = [];
    for (const [i, at] of started.entries()) {
      const id = await run(src, at);
      await company(`run${i}.example`, id);
      ids.push(id);
    }

    const first = await app.request("/pipelines?state=all&limit=2");
    expect(first.status).toBe(200);
    const page1 = (await first.json()) as { items: { runId: string }[]; nextCursor: string };
    expect(page1.items.map((p) => p.runId)).toEqual(ids.slice(0, 2));

    const second = await app.request(`/pipelines?state=all&limit=2&cursor=${page1.nextCursor}`);
    const page2 = (await second.json()) as { items: { runId: string }[]; nextCursor: null };
    expect(page2.items.map((p) => p.runId)).toEqual(ids.slice(2));
    expect(page2.nextCursor).toBeNull();

    const crossed = await app.request(`/pipelines?state=active&cursor=${page1.nextCursor}`);
    expect(crossed.status).toBe(400);
  });
});

describe("source_run_backfill migration", () => {
  /** Runs the statements of the source_run_backfill migration file. */
  async function runBackfill() {
    const dir = join(import.meta.dir, "../drizzle");
    const file = readdirSync(dir).find((f) => f.endsWith("_source_run_backfill.sql"));
    if (!file) throw new Error("migration file missing");
    const text = await Bun.file(join(dir, file)).text();
    for (const statement of text.split("--> statement-breakpoint")) {
      await db.execute(sql.raw(statement));
    }
  }

  async function seen(domain: string, firstSeenAt: string, sourceIds: string[]) {
    const [row] = await db.execute<{ id: string }>(sql`
      INSERT INTO companies (domain, name, first_seen_at, last_seen_at)
      VALUES (${domain}, ${domain}, ${firstSeenAt}::timestamptz, ${firstSeenAt}::timestamptz)
      RETURNING id`);
    if (!row) throw new Error("company not created");
    for (const sourceId of sourceIds) {
      await db
        .insert(companySources)
        .values({ companyId: row.id, sourceId, facts: {}, sourceUrl: "https://list.example/" });
    }
    return row.id;
  }

  const runOf = async () =>
    (
      await db
        .select({ domain: companies.domain, runId: companies.sourceRunId })
        .from(companies)
        .orderBy(asc(companies.domain))
    ).map((r) => [r.domain, r.runId]);

  test("the backfill assigns an existing company to the run that created it", async () => {
    const yc = await source("yc");
    const list = await source("list");
    const ycFirst = await run(yc, new Date("2026-11-01T09:00:00.123Z"));
    const ycSecond = await run(yc, new Date("2026-11-02T09:00:00.000Z"));
    const listRun = await run(list, new Date("2026-11-01T12:00:00.000Z"));
    // Seen in the first yc run, at microsecond precision.
    await seen("willy.example", "2026-11-01T09:00:00.123456Z", [yc, list]);
    // First listed by `list`, later seen by yc too.
    await seen("howard.example", "2026-11-01T12:00:00.000Z", [yc, list]);
    await seen("oliver.example", "2026-11-02T09:00:00.000Z", [yc]);
    await seen("ben.example", "2026-10-30T09:00:00.000Z", [yc]);
    const kept = await seen("stanley.example", "2026-11-01T09:00:00.123Z", [yc]);
    await db.update(companies).set({ sourceRunId: ycSecond }).where(eq(companies.id, kept));

    await runBackfill();
    const once = await runOf();
    await runBackfill();

    expect(once).toEqual([
      ["ben.example", null],
      ["howard.example", listRun],
      ["oliver.example", ycSecond],
      ["stanley.example", ycSecond],
      ["willy.example", ycFirst],
    ]);
    expect(await runOf()).toEqual(once);
  });
});
