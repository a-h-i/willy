import { beforeEach, describe, expect, test } from "bun:test";
import {
  type Candidate,
  DEFAULT_FILTERS,
  JOBS,
  signalKey,
  TENDER_SELECTION_DEFAULT,
  type TenderRecord,
  tenderSignal,
} from "@willy/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import {
  type CitationSnapshot,
  companies,
  fits,
  leads,
  reevaluations,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
  sources,
} from "../src/db/schema";
import { sweepTenders } from "../src/enrich/retention";
import { enqueueStep } from "../src/flows/enqueue";
import { runSweeps } from "../src/scheduler";
import { runSourceNow } from "../src/sources/repo";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  heldTransaction,
  insertFit,
  lockWaits,
  resetDb,
  testDb,
} from "./helpers";

let db: Db;
const t = new Date("2026-12-01T10:00:00.000Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(t.getTime() + days * DAY);
const OLD = new Date("2024-11-30T10:00:00.000Z");
const YOUNG = new Date("2024-12-02T10:00:00.000Z");

async function createCompany(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, statusAt: t, rulesEvaluatedAt: at(-1) });
  return row;
}

function record(noticeId: string, publishedAt: Date): TenderRecord {
  return {
    source: "ted",
    noticeId,
    role: "buyer",
    title: `Hosting services ${noticeId}`,
    buyer: "Loman Agency",
    url: `https://ted.europa.eu/en/notice/-/detail/${noticeId}`,
    publishedAt: publishedAt.toISOString(),
    cpv: ["72400000"],
    matchedBy: "code",
    noticeType: "tender",
  };
}

/** Stores a tender signal of the company published at `publishedAt` with its first-seen row and flag; returns its key. */
async function addTender(companyId: string, noticeId: string, publishedAt: Date): Promise<string> {
  const s = tenderSignal(record(noticeId, publishedAt));
  const key = signalKey(s);
  await db.insert(signals).values({
    companyId,
    step: s.step,
    type: s.type,
    value: s.value,
    url: s.url,
    strength: s.strength,
    observedAt: publishedAt,
    key,
    evidence: s.evidence ?? null,
  });
  await db.insert(signalFirstSeen).values({ companyId, key, firstSeenAt: publishedAt });
  await db.insert(signalFlags).values({ companyId, signalKey: key, signalType: "tender" });
  return key;
}

function tenderSnapshot(noticeId: string, publishedAt: Date): CitationSnapshot {
  const s = tenderSignal(record(noticeId, publishedAt));
  return {
    source: "signal",
    key: signalKey(s),
    type: s.type,
    step: s.step,
    strength: s.strength,
    value: s.value,
    url: s.url,
    observedAt: publishedAt.toISOString(),
    firstSeenAt: publishedAt.toISOString(),
  };
}

async function createService() {
  const [service] = await db
    .insert(services)
    .values({
      slug: "mail",
      name: "Mail",
      pitch: "p",
      active: true,
      activatedAt: ACTIVATED_AT,
      llmThreshold: 0,
    })
    .returning();
  if (!service) throw new Error("service not created");
  return service;
}

const tenderKeys = async (companyId: string) =>
  (
    await db
      .select({ key: signals.key })
      .from(signals)
      .where(and(eq(signals.companyId, companyId), eq(signals.type, "tender")))
      .orderBy(asc(signals.key))
  ).map((r) => r.key);

const companyRow = async (id: string) => {
  const [row] = await db.select().from(companies).where(eq(companies.id, id));
  if (!row) throw new Error("company missing");
  return row;
};

/** Queues and claims a TED run whose single party is the company, carrying a tender published at `publishedAt`. */
async function claimTedRun(domain: string, noticeId: string, publishedAt: Date) {
  const [source] = await db
    .insert(sources)
    .values({
      kind: "ted",
      name: "TED",
      config: { ...TENDER_SELECTION_DEFAULT, countries: ["RO"] },
      filters: DEFAULT_FILTERS,
    })
    .returning({ id: sources.id });
  if (!source) throw new Error("source not created");
  const workerId = (await createWorkerToken(db, "w1")).id;
  const run = await runSourceNow(db, source.id, t);
  const jobId = typeof run === "object" ? run?.jobId : undefined;
  const [job] = await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, { now: t });
  if (!job || job.id !== jobId) throw new Error("run not claimed");
  const tender = record(noticeId, publishedAt);
  const party: Candidate = {
    name: domain,
    url: `https://www.${domain}/`,
    domain,
    sourceUrl: tender.url,
    facts: { country: "RO" },
    tenders: [tender],
  };
  return { job, result: { candidates: [party] }, key: signalKey(tenderSignal(tender)) };
}

const currentFits = (companyId: string) =>
  db
    .select({ citations: fits.citations, staleAt: fits.staleAt })
    .from(fits)
    .where(and(eq(fits.companyId, companyId), sql`${fits.supersededAt} IS NULL`));

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("tender retention", () => {
  test("a tender older than 24 months goes with its first-seen row and flag, and one younger stays", async () => {
    const loman = await createCompany();
    await addTender(loman.id, "1-2024", OLD);
    const young = await addTender(loman.id, "2-2024", YOUNG);

    expect(await sweepTenders(db, t)).toBe(1);

    expect(await tenderKeys(loman.id)).toEqual([young]);
    const seen = await db
      .select({ key: signalFirstSeen.key })
      .from(signalFirstSeen)
      .where(eq(signalFirstSeen.companyId, loman.id));
    expect(seen).toEqual([{ key: young }]);
    const flags = await db
      .select({ key: signalFlags.signalKey })
      .from(signalFlags)
      .where(eq(signalFlags.companyId, loman.id));
    expect(flags).toEqual([{ key: young }]);
  });

  test("the company is marked and a prospect's fit is stale after the pass", async () => {
    const loman = await createCompany();
    const service = await createService();
    await addTender(loman.id, "1-2024", OLD);
    const before = await companyRow(loman.id);
    await insertFit(db, {
      companyId: loman.id,
      serviceId: service.id,
      createdAt: at(-1),
      mergeSeq: before.mergeSeq,
    });

    await sweepTenders(db, t);

    expect((await companyRow(loman.id)).mergeSeq).toBe(before.mergeSeq + 1);
    const marks = await db
      .select({ companyId: reevaluations.companyId, requested: reevaluations.requested })
      .from(reevaluations);
    expect(marks).toEqual([{ companyId: loman.id, requested: 1 }]);
    expect((await currentFits(loman.id)).map((f) => f.staleAt)).toEqual([null]);

    expect(await drainReevaluations(db, at(1))).toBe(1);
    expect((await currentFits(loman.id)).map((f) => f.staleAt)).toEqual([at(1)]);
  });

  test("a company with only young tenders is not touched", async () => {
    const loman = await createCompany();
    const young = await addTender(loman.id, "2-2024", YOUNG);
    const before = await companyRow(loman.id);

    expect(await sweepTenders(db, t)).toBe(0);

    expect(await tenderKeys(loman.id)).toEqual([young]);
    expect((await companyRow(loman.id)).mergeSeq).toBe(before.mergeSeq);
    expect(await db.select().from(reevaluations)).toEqual([]);
  });

  test("a completion on the same company commits while the sweep holds it", async () => {
    const workerId = (await createWorkerToken(db, "w1")).id;
    const loman = await createCompany();
    const oldKey = await addTender(loman.id, "1-2024", OLD);
    await db.transaction((tx) =>
      enqueueStep(
        tx,
        loman,
        "feeds",
        "feed_fetch",
        { urls: ["https://loman.example/feed"], maxFeeds: 3, maxItems: 10 },
        t,
      ),
    );
    const [step] = await claimFor(db, workerId, [...JOBS.feed_fetch.requires], 1, 60, { now: t });
    if (!step) throw new Error("feeds step not claimed");

    const gate = await heldTransaction(db, (tx) =>
      tx.select().from(signals).where(eq(signals.key, oldKey)).for("update"),
    );
    const swept = sweepTenders(db, t);
    await lockWaits(db, 1, swept);
    const heldBySweep = await db.transaction((tx) =>
      lockCompany(tx, loman.id, { skipLocked: true }),
    );
    const outcome = await completeJob(db, step, { items: [] }, { now: t });
    gate.release();
    await gate.done;

    expect(heldBySweep).toBe(false);
    expect(outcome).toBe("ok");
    expect(await swept).toBe(1);
    expect(await tenderKeys(loman.id)).toEqual([]);
  });

  test("a tender landing waits for a sweep that holds the company, and both commit", async () => {
    const loman = await createCompany();
    const oldKey = await addTender(loman.id, "1-2024", OLD);
    const run = await claimTedRun("loman.example", "3-2026", at(-5));

    const gate = await heldTransaction(db, (tx) =>
      tx.select().from(signals).where(eq(signals.key, oldKey)).for("update"),
    );
    const swept = sweepTenders(db, t);
    await lockWaits(db, 1, swept);
    const landed = completeJob(db, run.job, run.result, { now: t });
    await lockWaits(db, 2, Promise.race([swept, landed]));
    gate.release();
    await gate.done;

    const [deleted, outcome] = await Promise.all([swept, landed]);
    expect([deleted, outcome]).toEqual([1, "ok"]);
    expect(await tenderKeys(loman.id)).toEqual([run.key]);
  });

  test("a sweep waits for a tender landing that holds the company, and both commit", async () => {
    const loman = await createCompany();
    await addTender(loman.id, "1-2024", OLD);
    const run = await claimTedRun("loman.example", "3-2026", at(-5));
    const young = tenderSignal(record("3-2026", at(-5)));

    const gate = await heldTransaction(db, (tx) =>
      tx.insert(signals).values({
        companyId: loman.id,
        step: young.step,
        type: young.type,
        value: young.value,
        url: young.url,
        strength: young.strength,
        observedAt: at(-5),
        key: run.key,
      }),
    );
    const landed = completeJob(db, run.job, run.result, { now: t });
    await lockWaits(db, 1, landed);
    const swept = sweepTenders(db, t);
    await lockWaits(db, 2, Promise.race([swept, landed]));
    gate.release();
    await gate.done;

    const [deleted, outcome] = await Promise.all([swept, landed]);
    expect([deleted, outcome]).toEqual([1, "ok"]);
    expect(await tenderKeys(loman.id)).toEqual([run.key]);
  });

  test("a fit's snapshot still cites the deleted tender", async () => {
    const loman = await createCompany();
    const service = await createService();
    await addTender(loman.id, "1-2024", OLD);
    const snapshot = tenderSnapshot("1-2024", OLD);
    await insertFit(db, { companyId: loman.id, serviceId: service.id, citations: [snapshot] });

    await sweepTenders(db, t);
    await drainReevaluations(db, at(1));

    expect(await tenderKeys(loman.id)).toEqual([]);
    expect((await currentFits(loman.id)).map((f) => f.citations)).toEqual([[snapshot]]);
  });

  test("runSweeps reports tendersDeleted", async () => {
    const loman = await createCompany();
    await addTender(loman.id, "1-2024", OLD);

    expect((await runSweeps(db, t)).tendersDeleted).toBe(1);
    expect((await runSweeps(db, t)).tendersDeleted).toBe(0);
  });
});
