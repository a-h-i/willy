import { beforeEach, describe, expect, test } from "bun:test";
import { EMBED_MODEL, embedCapability, JOBS, modelId } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companyKeywords,
  jobs,
  reevaluations,
  settings,
  textEmbeddings,
} from "../src/db/schema";
import { putResult } from "../src/flows/results";
import {
  queueAllMissingEmbeds,
  queueMissingEmbeds,
  recordFailedEmbeds,
} from "../src/industry/embeds";
import { type IssueRecorder, issueRecorder } from "../src/issues/record";
import { fail } from "../src/jobs/queue";
import { ensureLead } from "../src/leads/lifecycle";
import { requestReevaluation } from "../src/reevaluation/mark";
import { runSweeps, tick } from "../src/scheduler";
import { createWorkerToken } from "../src/workers/tokens";
import {
  claimFor,
  completeEmbeds,
  drainReevaluations,
  lockWaits,
  resetDb,
  testDb,
  whileCompanyHeld,
} from "./helpers";

let db: Db;
let recorder: IssueRecorder;
const t = new Date("2026-12-03T10:00:00.000Z");
const DAY = 86_400_000;
const at = (seconds: number) => new Date(t.getTime() + seconds * 1_000);
const days = (n: number) => new Date(t.getTime() + n * DAY);
const MODEL = modelId(EMBED_MODEL);

const unit = (i: number) => Array.from({ length: 256 }, (_, j) => (j === i ? 1 : 0));

async function createCompany(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, row.id, t));
  return row;
}

/** Gives the company these Wikidata keywords and runs a merge pass at `now`. */
async function withKeywords(companyId: string, keywords: string[], now: Date) {
  await db.transaction(async (tx) => {
    await putResult(tx, companyId, "wikidata", { findings: [], keywords }, null, now);
    await requestReevaluation(tx, companyId, now, { merge: true });
  });
  await drainReevaluations(db, now, recorder);
}

const embedJobs = () =>
  db
    .select()
    .from(jobs)
    .where(eq(jobs.type, "embed_texts"))
    .orderBy(asc(jobs.createdAt), asc(jobs.id));

const queuedTexts = async () =>
  (await embedJobs())
    .filter((j) => j.status === "queued")
    .map((j) => JOBS.embed_texts.payload.parse(j.payload).texts)
    .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1));

const embeddings = () =>
  db
    .select({
      text: textEmbeddings.text,
      model: textEmbeddings.model,
      failedAt: textEmbeddings.failedAt,
      failedByJob: textEmbeddings.failedByJob,
      embedded: sql<boolean>`${textEmbeddings.embedding} IS NOT NULL`,
    })
    .from(textEmbeddings)
    .orderBy(asc(textEmbeddings.text));

async function markOf(companyId: string) {
  const [row] = await db.select().from(reevaluations).where(eq(reevaluations.companyId, companyId));
  return row;
}

/** Claims the queued embed job and fails it at every attempt, a minute apart from `start`. */
async function failEmbedJob(start: Date): Promise<Date> {
  const workerId = (await createWorkerToken(db, `failing-${start.getTime()}`)).id;
  let now = start;
  for (let attempt = 0; attempt < JOBS.embed_texts.maxAttempts; attempt++) {
    const [job] = await claimFor(db, workerId, [...JOBS.embed_texts.requires], 1, 60, { now });
    if (!job) throw new Error("no embed job to claim");
    expect(await fail(db, job.id, job.leaseToken, "model download failed", { now })).not.toBe(
      "lost",
    );
    now = new Date(now.getTime() + 10 * 60_000);
  }
  const [failed] = await db
    .select({ status: jobs.status })
    .from(jobs)
    .where(and(eq(jobs.type, "embed_texts"), eq(jobs.status, "failed")));
  expect(failed?.status).toBe("failed");
  return now;
}

const sweep = (now: Date) => db.transaction((tx) => recordFailedEmbeds(tx, now));

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  recorder = issueRecorder(db, silentLogger, () => t);
});

describe("embed jobs for keyword texts", () => {
  test("new keyword texts queue one embed job; texts already embedded or failed queue none", async () => {
    const loman = await createCompany("loman.example");
    await db.insert(textEmbeddings).values([
      { model: MODEL, text: "freight", embedding: unit(0) },
      { model: MODEL, text: "haulage", embedding: null, failedAt: t },
      { model: "other-model:000000000000", text: "logistics", embedding: unit(1) },
    ]);

    await withKeywords(loman.id, ["logistics", "freight", "haulage", "customs"], t);

    const [job, ...rest] = await embedJobs();
    expect(rest).toEqual([]);
    expect(job?.payload).toEqual({ model: MODEL, texts: ["customs", "logistics"] });
    expect(job?.requires).toContain(embedCapability(EMBED_MODEL));
    expect(job?.idempotencyKey).toMatch(new RegExp(`^embed:${MODEL}:[0-9a-f]{16}$`));

    await completeEmbeds(db, (text) => unit(text.length), { now: at(1) });
    await withKeywords(loman.id, ["logistics", "freight", "haulage", "customs", "freight"], at(2));

    expect(await queuedTexts()).toEqual([]);
    expect(await embedJobs()).toHaveLength(1);
  });

  test("more than 128 new texts queue sorted batches of 128", async () => {
    const texts = Array.from({ length: 130 }, (_, i) => `kw ${String(i).padStart(3, "0")}`);

    const queued = await db.transaction((tx) => queueMissingEmbeds(tx, texts.toReversed(), t));

    expect(queued).toBe(2);
    expect(await queuedTexts()).toEqual([texts.slice(0, 128), texts.slice(128)]);
  });

  test("the same batch queued twice is one job", async () => {
    await db.transaction((tx) => queueMissingEmbeds(tx, ["freight", "haulage"], t));
    const again = await db.transaction((tx) =>
      queueMissingEmbeds(tx, ["haulage", "freight", "haulage"], at(1)),
    );

    expect(again).toBe(0);
    expect(await queuedTexts()).toEqual([["freight", "haulage"]]);
  });

  test("an embed landing stores the vectors and marks every company holding the texts, without merge", async () => {
    const loman = await createCompany("loman.example");
    const wagner = await createCompany("wagner.example");
    const oliver = await createCompany("oliver.example");
    await db.insert(textEmbeddings).values({ model: MODEL, text: "pens", embedding: unit(9) });
    await withKeywords(loman.id, ["freight", "haulage"], t);
    await withKeywords(wagner.id, ["freight"], t);
    await withKeywords(oliver.id, ["pens"], t);
    const before = {
      loman: await markOf(loman.id),
      wagner: await markOf(wagner.id),
      oliver: await markOf(oliver.id),
    };

    expect(await completeEmbeds(db, (text) => unit(text.length), { now: at(5) })).toBe(2);

    expect(await embeddings()).toMatchObject([
      { text: "freight", model: MODEL, embedded: true, failedAt: null, failedByJob: false },
      { text: "haulage", model: MODEL, embedded: true, failedAt: null, failedByJob: false },
      { text: "pens", embedded: true },
    ]);
    const [stored] = await db.execute<{ embedding: string }>(
      sql`SELECT embedding::text AS embedding FROM ${textEmbeddings} WHERE text = 'haulage'`,
    );
    expect(JSON.parse(stored?.embedding ?? "[]")).toEqual(unit(7));
    for (const company of ["loman", "wagner"] as const) {
      const mark = await markOf(company === "loman" ? loman.id : wagner.id);
      expect(mark?.requested).toBeGreaterThan(before[company]?.requested ?? 0);
      expect(mark?.mergeAt).toBe(before[company]?.mergeAt ?? null);
    }
    expect((await markOf(oliver.id))?.requested).toBe(before.oliver?.requested);
    const results = await db
      .select({ result: jobs.result })
      .from(jobs)
      .where(eq(jobs.type, "embed_texts"));
    expect(results).toEqual([{ result: null }, { result: null }]);
  });

  test("a null vector is stored as failed and the company's tags still settle", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["ꙮꙮ", "freight"], t);

    await completeEmbeds(db, (text) => (text === "ꙮꙮ" ? null : unit(1)), { now: at(1) });
    await drainReevaluations(db, at(2), recorder);
    await withKeywords(loman.id, ["ꙮꙮ", "freight"], at(3));

    expect(await embeddings()).toMatchObject([
      { text: "freight", embedded: true, failedAt: null },
      { text: "ꙮꙮ", embedded: false, failedAt: at(1), failedByJob: false },
    ]);
    const mark = await markOf(loman.id);
    expect(mark?.done).toBe(mark?.requested);
    expect(await queuedTexts()).toEqual([]);
  });
});

describe("failed embed jobs", () => {
  test("a failed embed job's texts are recorded as failed, and seven days later are queued again", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight", "haulage"], t);
    const failedAt = await failEmbedJob(at(1));
    await drainReevaluations(db, failedAt, recorder);
    const before = await markOf(loman.id);

    await sweep(failedAt);

    expect(await embeddings()).toMatchObject([
      { text: "freight", embedded: false, failedAt, failedByJob: true },
      { text: "haulage", embedded: false, failedAt, failedByJob: true },
    ]);
    expect((await markOf(loman.id))?.requested).toBe((before?.requested ?? 0) + 1);
    await withKeywords(loman.id, ["freight", "haulage"], at(3_600));
    expect(await queuedTexts()).toEqual([]);

    await sweep(new Date(failedAt.getTime() + 6 * DAY));
    expect(await embeddings()).toHaveLength(2);
    expect(await queuedTexts()).toEqual([]);

    await sweep(new Date(failedAt.getTime() + 7 * DAY + 60_000));
    expect(await embeddings()).toEqual([]);
    expect(await queuedTexts()).toEqual([["freight", "haulage"]]);
  });

  test("the sweep reads only jobs failed since its last run", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    const firstFailed = await failEmbedJob(at(1));
    await sweep(firstFailed);
    await db.delete(textEmbeddings);

    await sweep(days(1));
    expect(await embeddings()).toEqual([]);

    await withKeywords(loman.id, ["freight", "haulage"], days(2));
    const secondFailed = await failEmbedJob(days(2));
    await sweep(secondFailed);

    expect((await embeddings()).map((e) => e.text)).toEqual(["freight", "haulage"]);
  });

  test("the scheduler tick runs the sweep", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    const failedAt = await failEmbedJob(at(1));

    await tick(db, new Date(failedAt.getTime() + 1_000));

    expect(await embeddings()).toMatchObject([{ text: "freight", failedByJob: true }]);
  });
});

describe("embed locks", () => {
  test("an embed landing marks a company another transaction holds without waiting for it", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    const before = await markOf(loman.id);

    await whileCompanyHeld(db, loman.id, async () => {
      expect(await completeEmbeds(db, () => unit(1), { now: at(1) })).toBe(1);
    });

    expect((await markOf(loman.id))?.requested).toBe((before?.requested ?? 0) + 1);
  });

  test("the failed-embed sweep marks a company another transaction holds without waiting for it", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    const failedAt = await failEmbedJob(at(1));
    const before = await markOf(loman.id);

    await whileCompanyHeld(db, loman.id, () => sweep(failedAt));

    expect((await markOf(loman.id))?.requested).toBe((before?.requested ?? 0) + 1);
  });
});

describe("the failed-embed sweep in the tick", () => {
  test("a tick refreshing a stale company does not deadlock with a run holding a mark and then that company", async () => {
    const a = await createCompany("a.example");
    const b = await createCompany("b.example");
    await withKeywords(a.id, ["freight"], t);
    const failedAt = await failEmbedJob(at(1));
    await drainReevaluations(db, failedAt, recorder);
    await db
      .update(companies)
      .set({ firstSeenAt: days(-60), lastEnrichedAt: null, enrichRequestedAt: null })
      .where(eq(companies.id, b.id));
    const now = new Date(failedAt.getTime() + 1_000);

    let markHeld = () => {};
    const holding = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    let goOn = () => {};
    const gate = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const run = db.transaction(async (tx) => {
      await requestReevaluation(tx, a.id, now);
      markHeld();
      await gate;
      await tx.update(companies).set({ lastSeenAt: now }).where(eq(companies.id, b.id));
    });
    await holding;
    const ticking = tick(db, now);
    await lockWaits(db, 1, ticking);
    goOn();

    const outcomes = await Promise.allSettled([run, ticking]);

    expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await embeddings()).toMatchObject([{ text: "freight", failedByJob: true }]);
  });

  test("a job failure committed just after a sweep is read by the next one", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await failEmbedJob(at(1));
    const [job] = await db
      .select({ at: jobs.updatedAt })
      .from(jobs)
      .where(eq(jobs.status, "failed"));
    const failedAt = job?.at ?? t;
    const sweptAt = new Date(failedAt.getTime() + 60_000);
    await db.insert(settings).values({ key: "lastFailedEmbedSweep", value: sweptAt.toISOString() });

    await sweep(new Date(sweptAt.getTime() + 60_000));

    expect(await embeddings()).toMatchObject([{ text: "freight", failedByJob: true }]);
  });
});

describe("embeds on start", () => {
  test("once a day, rows of texts no keyword or anchor holds are deleted", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await completeEmbeds(db, () => unit(0), { now: at(1) });
    await db.insert(textEmbeddings).values([
      { model: MODEL, text: "old keyword", embedding: unit(1) },
      { model: MODEL, text: "Retail — Shops", embedding: null, failedAt: t, failedByJob: true },
    ]);

    expect((await runSweeps(db, at(2))).embedsDeleted).toBe(2);
    expect((await db.select().from(textEmbeddings)).map((r) => r.text)).toEqual(["freight"]);

    await db.insert(textEmbeddings).values({ model: MODEL, text: "later", embedding: unit(1) });
    expect((await runSweeps(db, at(3))).embedsDeleted).toBe(0);
    expect((await runSweeps(db, days(1))).embedsDeleted).toBe(1);
  });

  test("the unheld sweep queues a held text whose row is missing", async () => {
    const loman = await createCompany("loman.example");
    await withKeywords(loman.id, ["freight"], t);
    await completeEmbeds(db, () => unit(0), { now: at(1) });
    await db.delete(textEmbeddings);

    await runSweeps(db, at(2));

    expect(await queuedTexts()).toEqual([["freight"]]);
  });

  test("on start, texts without a vector for the model are queued", async () => {
    const loman = await createCompany("loman.example");
    const wagner = await createCompany("wagner.example");
    await db.insert(companyKeywords).values([
      { companyId: loman.id, text: "freight", origin: "wikidata", weight: 1 },
      { companyId: loman.id, text: "haulage", origin: "site_meta", weight: 0.7 },
      { companyId: wagner.id, text: "freight", origin: "site_meta", weight: 0.7 },
      { companyId: wagner.id, text: "customs", origin: "tender", weight: 0.8 },
      { companyId: wagner.id, text: "pens", origin: "tender", weight: 0.8 },
    ]);
    await db.insert(textEmbeddings).values([
      { model: MODEL, text: "pens", embedding: unit(2) },
      { model: "other-model:000000000000", text: "haulage", embedding: unit(3) },
    ]);

    const queued = await queueAllMissingEmbeds(db, t);

    expect(queued).toBe(1);
    expect(await queuedTexts()).toEqual([["customs", "freight", "haulage"]]);
  });
});
