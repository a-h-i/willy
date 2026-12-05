import { beforeEach, describe, expect, test } from "bun:test";
import { type Rule, type Service, signalKey, TENDER_SELECTION_DEFAULT } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import {
  attachments,
  companies,
  issues,
  jobs,
  leads,
  reevaluations,
  ruleResults,
  services,
  sessions,
  settings,
  signalFirstSeen,
  signals,
  sources,
  users,
  workerSessions,
} from "../src/db/schema";
import { objectKey } from "../src/entries/attachments";
import { issueRecorder } from "../src/issues/record";
import { enqueue } from "../src/jobs/queue";
import { requestReevaluation } from "../src/reevaluation/mark";
import { evaluateCompany } from "../src/rules/evaluate";
import {
  BACKFILL_DAILY_CAP,
  backfillM11,
  runSweeps,
  SCHEDULER_LOCK_KEY,
  startScheduler,
  tick,
} from "../src/scheduler";
import { editService } from "../src/services/commands";
import { openSession } from "../src/workers/sessions";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  captureLogs,
  claimFor,
  heldTransaction,
  IDENTIFY,
  lockWaits,
  resetDb,
  seedUser,
  serviceStamp,
  testDb,
  webActor,
} from "./helpers";
import { type MemoryStore, memoryStore } from "./memory-store";

let db: Db;
const t = new Date("2026-06-01T12:00:00Z");
const DAY_MS = 86_400_000;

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

    expect((await tick(db, t, silentLogger)).sourcesQueued).toBe(2);
    expect((await tick(db, at(30_000), silentLogger)).sourcesQueued).toBe(0);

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

  test("the scheduler never queues the Manual source", async () => {
    const manual = await createSource("Manual", { kind: "manual", enabled: true, lastRunAt: null });
    const result = await tick(db, t, silentLogger);
    expect(result.sourcesQueued).toBe(0);
    expect(result.invalidSources).toEqual([]);
    const keys = (await sourceRuns()).map((r) => r.idempotencyKey);
    expect(keys).not.toContain(`source:${manual}`);
  });

  test("a scheduled source run is claimed before older enrich jobs", async () => {
    await enqueue(db, "enrich_dns", { domain: "older.example" }, { now: at(-DAY_MS) });
    const source = await createSource("fresh");
    await tick(db, t, silentLogger);

    const worker = (await createWorkerToken(db, "w1")).id;
    const [first] = await claimFor(
      db,
      worker,
      ["net", "tool:dnsx", "job:source_run", "job:enrich_dns"],
      1,
      60,
      { now: at(1000) },
    );

    expect(first?.type).toBe("source_run");
    expect(first?.payload).toMatchObject({ sourceId: source });
  });

  test("a due TED source is queued asking from a day before its cursor", async () => {
    await createSource("TED", {
      kind: "ted",
      config: { ...TENDER_SELECTION_DEFAULT, countries: ["RO"] },
      cursorAt: new Date("2026-05-30T08:00:00.000Z"),
    });

    await tick(db, t);

    const [run] = await sourceRuns();
    expect(run?.payload).toMatchObject({ kind: "ted", since: "2026-05-29T08:00:00.000Z" });
  });

  test("disabled or not-yet-due source is not queued", async () => {
    await createSource("disabled", { enabled: false });
    await createSource("recent", { lastRunAt: at(-59 * 60_000) });

    expect((await tick(db, t, silentLogger)).sourcesQueued).toBe(0);
    expect(await sourceRuns()).toHaveLength(0);
  });

  test("a source with an invalid config is skipped and the rest still run", async () => {
    const broken = await createSource("broken", { kind: "list", config: {} as never });
    const good = await createSource("good");

    const result = await tick(db, t, silentLogger);

    expect(result.sourcesQueued).toBe(1);
    expect(result.invalidSources).toMatchObject([{ sourceId: broken }]);
    expect((await sourceRuns()).map((r) => r.idempotencyKey)).toEqual([`source:${good}`]);
  });

  test("a queued source is logged at info", async () => {
    const id = await createSource("weekly");
    const logs = captureLogs("info");

    await tick(db, t, logs.logger);

    expect(logs.records()).toMatchObject([
      { level: 30, msg: "scheduler queued a source", sourceId: id, sourceName: "weekly" },
    ]);
  });

  test("a source whose run failed waits its interval", async () => {
    const id = await createSource("flaky");
    expect((await tick(db, t, silentLogger)).sourcesQueued).toBe(1);
    await db
      .update(jobs)
      .set({ status: "failed" })
      .where(eq(jobs.idempotencyKey, `source:${id}`));

    expect((await tick(db, at(59 * 60_000), silentLogger)).sourcesQueued).toBe(0);
    expect((await tick(db, at(60 * 60_000), silentLogger)).sourcesQueued).toBe(1);
  });

  test("expired leases are reaped", async () => {
    const { id } = await enqueue(db, "ping", { message: "hi" }, { now: t });
    await claimFor(db, (await createWorkerToken(db, "w1")).id, ["job:ping"], 1, 60, { now: t });

    expect((await tick(db, at(30_000), silentLogger)).reaped).toBe(0);
    expect((await tick(db, at(61_000), silentLogger)).reaped).toBe(1);

    const [job] = await db.select().from(jobs).where(eq(jobs.id, id));
    expect(job?.status).toBe("queued");
    expect(job?.lastError).toBe("lease expired");
  });

  test("the tick marks a session past expires_at ended as expired", async () => {
    const { id } = await createWorkerToken(db, "w1");
    const stale = await openSession(db, id, IDENTIFY, at(-121_000));
    const live = await openSession(db, id, IDENTIFY, at(-60_000));
    if (stale === "revoked" || live === "revoked") throw new Error("session not opened");

    expect(await tick(db, t, silentLogger)).toMatchObject({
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

    expect(await tick(db, t, silentLogger)).toMatchObject({
      sessionsExpired: 0,
      sessionsPruned: 1,
    });

    const kept = await db.select({ id: workerSessions.id }).from(workerSessions);
    expect(kept).toEqual([{ id: recent }]);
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

    await db
      .insert(settings)
      .values({ key: "m11BackfillBefore", value: at(-200 * DAY_MS).toISOString() });

    expect((await tick(db, t, silentLogger)).refreshed).toBe(50);
    const oldest50 = ["never.example", ...stale.slice(6).map((c) => c.domain)];
    expect((await dnsJobDomains()).map((j) => j.domain).sort()).toEqual(oldest50.sort());
    const tags = await db
      .select({ key: jobs.idempotencyKey, node: jobs.flowNode, domain: companies.domain })
      .from(jobs)
      .innerJoin(companies, eq(companies.id, jobs.companyId))
      .where(eq(jobs.type, "enrich_dns"));
    expect(tags).toHaveLength(50);
    expect(
      tags.every((j) => j.node === "enrich_dns" && j.key === `flow:enrich_dns:${j.domain}`),
    ).toBe(true);
    expect((await tick(db, at(60 * 60_000), silentLogger)).refreshed).toBe(0);

    expect((await tick(db, at(DAY_MS), silentLogger)).refreshed).toBe(6);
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
    await claimFor(db, (await createWorkerToken(db, "w1")).id, ["job:ping"], 1, 60, {
      now: at(-DAY_MS),
    });
    await db
      .insert(companies)
      .values({ domain: "old.example", name: "Old", firstSeenAt: at(-40 * DAY_MS) });

    const skipped = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${SCHEDULER_LOCK_KEY}::bigint)`);
      return tick(db, t, silentLogger);
    });

    expect(skipped).toMatchObject({ sourcesQueued: 0, reaped: 0, refreshed: 0, expired: [] });
    expect(await tick(db, t, silentLogger)).toMatchObject({
      sourcesQueued: 1,
      reaped: 1,
      refreshed: 1,
    });
  });
});

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const MAIL: Service = {
  slug: "mail",
  name: "Mail",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 1,
  active: true,
  rules: [MX_GOOGLE],
  llmThreshold: 25,
};

/** A wall-clock time offset from now, since service edits stamp `rulesUpdatedAt` with the real clock. */
const fromNow = (ms: number) => new Date(Date.now() + ms);

/** Creates a company with one Google MX signal. */
async function companyWithMail(domain: string) {
  const [company] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!company) throw new Error("company not created");
  await factsDone(db, company.id, t);
  const signal = {
    step: "dns" as const,
    type: "mx_provider" as const,
    value: { provider: "Google" },
    url: `https://${domain}`,
    strength: "medium" as const,
    observedAt: t,
  };
  const key = signalKey(signal);
  await db.insert(signals).values({ companyId: company.id, ...signal, key });
  await db.insert(signalFirstSeen).values({ companyId: company.id, key, firstSeenAt: t });
  return company.id;
}

async function scoreOf(companyId: string) {
  const rows = await db
    .select({ score: ruleResults.score })
    .from(ruleResults)
    .where(eq(ruleResults.companyId, companyId));
  return rows.map((r) => r.score);
}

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

  test("runSweeps reports postsDeleted", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning({ id: companies.id });
    if (!company) throw new Error("company not created");
    const url = "https://loman.example/blog/old";
    await db.insert(signals).values({
      companyId: company.id,
      step: "posts",
      type: "post",
      url,
      key: `post:${url}`,
      strength: "weak",
      observedAt: at(-400 * DAY_MS),
      value: { platform: "blog", title: "Old", role: "company" },
    });

    expect((await runSweeps(db, t)).postsDeleted).toBe(1);
    expect((await runSweeps(db, t)).postsDeleted).toBe(0);
  });

  test("rule edit re-evaluates on the next sweep without enqueuing jobs", async () => {
    await db.insert(services).values({ ...MAIL, activatedAt: ACTIVATED_AT });
    const loman = await companyWithMail("loman.example");
    await db.transaction((tx) => evaluateCompany(tx, loman, fromNow(-60_000)));
    await runSweeps(db, fromNow(-30_000));
    const jobsBefore = (await db.select().from(jobs)).length;

    await editService(
      db,
      "mail",
      { rules: [{ ...MX_GOOGLE, effect: { points: 10 } }] },
      await serviceStamp(db, "mail"),
      await webActor(db),
      new Date(),
    );
    const swept = await runSweeps(db, fromNow(1_000));

    expect(swept.rulesEvaluated).toBe(1);
    expect(await scoreOf(loman)).toEqual([10]);
    expect(await db.select().from(jobs)).toHaveLength(jobsBefore);
  });

  test("a settled company gets its fit job after the rules sweep", async () => {
    await db.insert(services).values({ ...MAIL, activatedAt: ACTIVATED_AT });
    await companyWithMail("loman.example");

    const swept = await runSweeps(db, fromNow(1_000));

    expect(swept).toMatchObject({ rulesEvaluated: 1, fitsQueued: 1, ranksRefreshed: 0 });
    expect(await db.select().from(jobs).where(eq(jobs.type, "qualify_fit"))).toHaveLength(1);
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

  test("the sweeps end by ranking a lead never ranked", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning({ id: companies.id });
    if (!company) throw new Error("company not created");
    await db.insert(leads).values({ companyId: company.id, statusAt: t });

    const swept = await runSweeps(db, t);

    expect(swept.ranksRefreshed).toBe(1);
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, company.id));
    expect(lead?.rankedAt).toEqual(t);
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

  test("one company failing in the sweep does not undo another's results", async () => {
    await db.insert(services).values({ ...MAIL, activatedAt: ACTIVATED_AT });
    const broken = await companyWithMail("aa-broken.example");
    const loman = await companyWithMail("loman.example");
    await db.execute(sql`
      CREATE FUNCTION fail_for_broken() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.company_id = ${sql.raw(`'${broken}'`)}::uuid THEN RAISE EXCEPTION 'broken company'; END IF;
        RETURN NEW;
      END $$
    `);
    await db.execute(sql`
      CREATE TRIGGER fail_for_broken BEFORE INSERT ON leads
      FOR EACH ROW EXECUTE FUNCTION fail_for_broken()
    `);
    const logs = captureLogs();
    try {
      const swept = await runSweeps(db, fromNow(1_000), issueRecorder(db, logs.logger));
      expect(swept.rulesEvaluated).toBe(1);
    } finally {
      await db.execute(sql`DROP TRIGGER fail_for_broken ON leads`);
      await db.execute(sql`DROP FUNCTION fail_for_broken()`);
    }

    expect(logs.records()).toMatchObject([{ level: 50, domain: "aa-broken.example" }]);
    expect(await scoreOf(broken)).toEqual([]);
    expect(await scoreOf(loman)).toEqual([30]);
    expect(await db.select().from(leads).where(eq(leads.companyId, loman))).toHaveLength(1);
  });
});

describe("backfillM11", () => {
  const OLD = at(-30 * DAY_MS);
  const run = (now: Date) => db.transaction((tx) => backfillM11(tx, now));

  async function oldCompanies(count: number, over: Partial<typeof companies.$inferInsert> = {}) {
    const rows = Array.from({ length: count }, (_, i) => {
      const domain = `c${String(i).padStart(3, "0")}.example`;
      return { domain, name: domain, firstSeenAt: OLD, ...over };
    });
    await db.insert(companies).values(rows);
    return rows.map((r) => r.domain);
  }

  const crawled = async () =>
    (
      await db
        .select({ domain: companies.domain })
        .from(companies)
        .where(sql`${companies.enrichRequestedAt} IS NOT NULL`)
        .orderBy(sql`${companies.domain} COLLATE "C"`)
    ).map((r) => r.domain);

  const lookups = async () =>
    (
      await db
        .select({ key: jobs.idempotencyKey })
        .from(jobs)
        .where(eq(jobs.type, "wikidata_lookup"))
        .orderBy(asc(jobs.idempotencyKey))
    ).map((r) => r.key);

  test("the first tick records the backfill time and queues up to 200 pre-M11 companies in domain order", async () => {
    const domains = await oldCompanies(BACKFILL_DAILY_CAP + 5);
    expect(await run(t)).toBe(BACKFILL_DAILY_CAP);
    const [before] = await db.select().from(settings).where(eq(settings.key, "m11BackfillBefore"));
    expect(before?.value).toBe(t.toISOString());
    expect(await crawled()).toEqual(domains.slice(0, BACKFILL_DAILY_CAP));
    expect(await lookups()).toEqual(
      domains.slice(0, BACKFILL_DAILY_CAP).map((d) => `flow:wikidata:${d}`),
    );
    expect(await db.select().from(reevaluations)).toHaveLength(0);
  });

  test("a second tick the same day queues none", async () => {
    await oldCompanies(3);
    expect(await run(t)).toBe(3);
    expect(await run(at(60_000))).toBe(0);
  });

  test("the next day queues the next 200 and later none", async () => {
    const domains = await oldCompanies(BACKFILL_DAILY_CAP + 5);
    await run(t);
    expect(await run(at(DAY_MS))).toBe(5);
    expect(await crawled()).toEqual(domains);
    expect(await run(at(2 * DAY_MS))).toBe(0);
    expect(await lookups()).toHaveLength(BACKFILL_DAILY_CAP + 5);
  });

  test("a company created after the backfill time is not queued", async () => {
    await oldCompanies(1);
    await run(t);
    await db
      .insert(companies)
      .values({ domain: "new.example", name: "new", firstSeenAt: at(1_000) });
    expect(await run(at(DAY_MS))).toBe(0);
    expect(await lookups()).not.toContain("flow:wikidata:new.example");
  });

  test("a company the daily refresh crawled since still gets its Wikidata lookup, once", async () => {
    await oldCompanies(1);
    await run(t);
    await db.delete(jobs);
    await db.update(companies).set({ enrichRequestedAt: at(60_000) });
    expect(await run(at(DAY_MS))).toBe(1);
    expect(await lookups()).toEqual(["flow:wikidata:c000.example"]);
    const [company] = await db.select().from(companies);
    expect(company?.enrichRequestedAt).toEqual(at(60_000));
    expect(await run(at(2 * DAY_MS))).toBe(0);
  });

  test("two runs at once queue each company once", async () => {
    await oldCompanies(4);
    const [one, two] = await Promise.all([run(t), run(t)]);
    expect([one, two].sort()).toEqual([0, 4]);
    expect(await lookups()).toHaveLength(4);
  });

  test("from the second day on, a second run waits for the batch in flight and finds the day done", async () => {
    await oldCompanies(2);
    await run(t);
    await db.delete(jobs);
    await db.update(companies).set({ enrichRequestedAt: null });
    const [second] = await db.select().from(companies).where(eq(companies.domain, "c001.example"));
    if (!second) throw new Error("company missing");
    const midBatch = await heldTransaction(db, (tx) => lockCompany(tx, second.id));
    const first = run(at(DAY_MS));
    await lockWaits(db, 1, first);
    const other = run(at(DAY_MS + 1_000));
    await lockWaits(db, 2, other);
    midBatch.release();
    await midBatch.done;
    expect([await first, await other]).toEqual([2, 0]);
    expect(await lookups()).toHaveLength(2);
  });

  test("its jobs queue below fresh work", async () => {
    await oldCompanies(1);
    await run(t);
    const rows = await db.select({ priority: jobs.priority }).from(jobs);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.priority < 0)).toBe(true);
  });

  test("a batch and a source run that locks a company, marks it, then locks another both commit", async () => {
    await oldCompanies(2);
    await db
      .insert(settings)
      .values({ key: "m11BackfillBefore", value: at(-DAY_MS).toISOString() });
    await db
      .update(companies)
      .set({ enrichRequestedAt: null })
      .where(eq(companies.domain, "c001.example"));
    await db
      .update(companies)
      .set({ enrichRequestedAt: at(-60_000) })
      .where(eq(companies.domain, "c000.example"));
    const [a, b] = await db.select().from(companies).orderBy(asc(companies.domain));
    if (!a || !b) throw new Error("companies missing");
    let batch: Promise<number> = Promise.resolve(0);
    const sourceRun = db.transaction(async (tx) => {
      await lockCompany(tx, a.id);
      await requestReevaluation(tx, a.id, t);
      batch = run(t);
      await lockWaits(db, 1, batch);
      await tx.update(companies).set({ name: "renamed" }).where(eq(companies.id, b.id));
    });
    await sourceRun;
    expect(await batch).toBe(2);
  });

  test("once a run picks none, later runs pick nothing", async () => {
    await oldCompanies(1);
    await run(t);
    expect(await run(at(DAY_MS))).toBe(0);
    await db.insert(companies).values({ domain: "late.example", name: "late", firstSeenAt: OLD });
    expect(await run(at(2 * DAY_MS))).toBe(0);
    expect(await lookups()).not.toContain("flow:wikidata:late.example");
  });

  test("a tick crawls a stale pre-M11 company once, for the refresh, and queues its lookup", async () => {
    await db.insert(companies).values({
      domain: "stale.example",
      name: "stale",
      firstSeenAt: OLD,
      lastEnrichedAt: at(-40 * DAY_MS),
    });
    expect((await tick(db, t, silentLogger)).refreshed).toBe(1);
    const dns = await db.select().from(jobs).where(eq(jobs.type, "enrich_dns"));
    expect(dns).toHaveLength(1);
    expect(await lookups()).toEqual(["flow:wikidata:stale.example"]);
  });

  test("the tick runs it", async () => {
    await oldCompanies(2);
    await tick(db, t, silentLogger);
    expect(await lookups()).toHaveLength(2);
  });
});

describe("startScheduler", () => {
  test("the research pass runs at most once an hour", async () => {
    const logs = captureLogs();
    const clock = [t, at(30_000), at(3_600_000)];
    let calls = 0;
    const passes = () => logs.records().filter((r) => r.msg === "research pass").length;
    const scheduler = startScheduler(db, {
      intervalMs: 5,
      logger: logs.logger,
      now: () => clock[Math.min(calls++, clock.length - 1)] ?? t,
    });
    try {
      for (let i = 0; i < 400 && (calls < 5 || passes() < 2); i++) await Bun.sleep(5);
    } finally {
      scheduler.stop();
      await Bun.sleep(50);
    }

    expect(passes()).toBe(2);
  });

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

  test("a tick is followed by a rules sweep", async () => {
    await db.insert(services).values({ ...MAIL, activatedAt: ACTIVATED_AT });
    const loman = await companyWithMail("loman.example");
    const scheduler = startScheduler(db, {
      intervalMs: 60_000,
      logger: silentLogger,
      now: () => fromNow(1_000),
    });
    try {
      for (let i = 0; i < 200 && (await scoreOf(loman)).length === 0; i++) await Bun.sleep(5);
    } finally {
      scheduler.stop();
      await Bun.sleep(50);
    }

    expect(await scoreOf(loman)).toEqual([30]);
  });

  test("a failing tick is logged and recorded, and the next tick still runs", async () => {
    await createSource("due");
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
      for (let i = 0; i < 200 && (await sourceRuns()).length === 0; i++) await Bun.sleep(5);
    } finally {
      scheduler.stop();
      await Bun.sleep(50);
    }

    expect(logs.records()).toMatchObject([{ level: 50, kind: "scheduler", msg: "clock broke" }]);
    expect(await sourceRuns()).toHaveLength(1);
    expect(await db.select().from(issues)).toMatchObject([
      { source: "api", kind: "scheduler", level: "error", lastMessage: "clock broke" },
    ]);
  });

  test("leases a tick reaped and sources with an invalid payload are recorded after it", async () => {
    const broken = await createSource("broken", { kind: "list", config: {} as never });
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
      for (let i = 0; i < 200 && (await db.select().from(issues)).length < 2; i++) {
        await Bun.sleep(5);
      }
    } finally {
      scheduler.stop();
      await Bun.sleep(50);
    }

    const recorded = await db.select().from(issues).orderBy(asc(issues.kind));
    expect(recorded).toMatchObject([
      { source: "job", kind: "ping", level: "warning", count: 2, lastMessage: "lease expired" },
      { source: "api", kind: "scheduler:source", level: "warning", detail: { sourceId: broken } },
    ]);
  });
});
