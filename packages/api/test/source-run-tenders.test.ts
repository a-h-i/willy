import { beforeEach, describe, expect, test } from "bun:test";
import {
  type Candidate,
  DEFAULT_FILTERS,
  type SourceRunOutput,
  TENDER_SELECTION_DEFAULT,
  type TenderRecord,
} from "@willy/shared";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  fits,
  jobs,
  leads,
  reevaluations,
  services,
  signals,
  sourceRuns,
  sources,
} from "../src/db/schema";
import { fail } from "../src/jobs/queue";
import { tick } from "../src/scheduler";
import { runSourceNow, updateSource } from "../src/sources/repo";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  insertFit,
  resetDb,
  testDb,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00Z");
const DAY_MS = 86_400_000;
const at = (ms: number) => new Date(t.getTime() + ms);

async function tedSource(name = "TED", overrides: Partial<typeof sources.$inferInsert> = {}) {
  const [row] = await db
    .insert(sources)
    .values({
      kind: "ted",
      name,
      config: { ...TENDER_SELECTION_DEFAULT, countries: ["RO"] },
      filters: DEFAULT_FILTERS,
      ...overrides,
    })
    .returning({ id: sources.id });
  if (!row) throw new Error("source not created");
  return row.id;
}

function tender(noticeId: string, over: Partial<TenderRecord> = {}): TenderRecord {
  return {
    source: "ted",
    noticeId,
    role: "buyer",
    title: `Hosting services ${noticeId}`,
    buyer: "Loman Agency",
    url: `https://ted.europa.eu/en/notice/-/detail/${noticeId}`,
    publishedAt: "2026-11-25T23:00:00.000Z",
    valueAmount: 120000,
    currency: "RON",
    cpv: ["72400000"],
    matchedBy: "code",
    noticeType: "tender",
    ...over,
  };
}

function party(domain: string, tenders: TenderRecord[]): Candidate {
  return {
    name: domain,
    url: `https://www.${domain}/`,
    domain,
    sourceUrl: tenders[0]?.url ?? "https://ted.europa.eu",
    facts: { country: "RO" },
    tenders,
  };
}

async function sinceOf(jobId: string) {
  const [job] = await db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.id, jobId));
  return (job?.payload as { since?: string } | undefined)?.since;
}

/** Queues the source through run-now, claims the run and returns its job and payload `since`. */
async function startRun(sourceId: string, now = t) {
  const queuedRun = await runSourceNow(db, sourceId, now);
  if (queuedRun === null || queuedRun === "manual") throw new Error("no run queued");
  const { jobId } = queuedRun;
  const [job] = await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, { now });
  if (!job || job.id !== jobId) throw new Error("run not claimed");
  return { job, since: await sinceOf(jobId) };
}

async function runTed(
  sourceId: string,
  candidates: Candidate[],
  extra: Omit<SourceRunOutput, "candidates"> = {},
  now = t,
) {
  const { job } = await startRun(sourceId, now);
  expect(await completeJob(db, job, { candidates, ...extra }, { now })).toBe("ok");
  const [run] = await db.select().from(sourceRuns).where(eq(sourceRuns.jobId, job.id));
  return run;
}

async function company(domain: string) {
  const [row] = await db.select().from(companies).where(eq(companies.domain, domain));
  if (!row) throw new Error(`no company ${domain}`);
  return row;
}

const tenderSignals = (companyId: string) =>
  db
    .select()
    .from(signals)
    .where(and(eq(signals.companyId, companyId), eq(signals.type, "tender")))
    .orderBy(asc(signals.key));

async function mark(companyId: string) {
  const [row] = await db.select().from(reevaluations).where(eq(reevaluations.companyId, companyId));
  return row;
}

async function cursorAt(sourceId: string) {
  const [row] = await db
    .select({ cursorAt: sources.cursorAt })
    .from(sources)
    .where(eq(sources.id, sourceId));
  return row?.cursorAt;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("tender source runs", () => {
  test("a run with tenders stores tender signals and marks the company with evidence and merge", async () => {
    const src = await tedSource();
    const run = await runTed(src, [
      party("loman.ro", [
        tender("2-2026", { publishedAt: "2026-11-27T23:00:00.000Z" }),
        tender("1-2026", { role: "winner", noticeType: "award" }),
      ]),
    ]);

    expect(run).toMatchObject({ found: 1, created: 1, dropped: 0 });
    const loman = await company("loman.ro");
    expect(loman.mergeSeq).toBe(1);
    const stored = await tenderSignals(loman.id);
    expect(stored.map((s) => [s.key, s.step, s.strength, s.observedAt, s.evidence])).toEqual([
      [
        "tender:ted|1-2026|winner",
        "tenders",
        "medium",
        new Date("2026-11-25T23:00:00.000Z"),
        "Hosting services 1-2026",
      ],
      [
        "tender:ted|2-2026|buyer",
        "tenders",
        "strong",
        new Date("2026-11-27T23:00:00.000Z"),
        "Hosting services 2-2026",
      ],
    ]);
    expect(stored[1]?.url).toBe("https://ted.europa.eu/en/notice/-/detail/2-2026");
    expect(stored[1]?.value).toEqual({
      source: "ted",
      noticeId: "2-2026",
      role: "buyer",
      title: "Hosting services 2-2026",
      buyer: "Loman Agency",
      valueAmount: 120000,
      currency: "RON",
      cpv: ["72400000"],
      matchedBy: "code",
      noticeType: "tender",
    });
    expect(await mark(loman.id)).toMatchObject({ requested: 1, evidenceAt: t, mergeAt: 1 });
  });

  test("a notice seen again in an overlapping run adds no signal and does not mark", async () => {
    const src = await tedSource();
    await runTed(src, [party("loman.ro", [tender("1-2026")])]);
    await drainReevaluations(db, t);
    const before = await company("loman.ro");
    const marked = await mark(before.id);

    await runTed(src, [party("loman.ro", [tender("1-2026")])], {}, at(DAY_MS));

    const after = await company("loman.ro");
    expect((await tenderSignals(after.id)).length).toBe(1);
    expect(after.mergeSeq).toBe(before.mergeSeq);
    expect((await mark(after.id))?.requested).toBe(marked?.requested);
  });

  test("tenders from two sources on one company accumulate", async () => {
    const one = await tedSource("TED one");
    const two = await tedSource("TED two");
    await runTed(one, [party("loman.ro", [tender("1-2026")])]);
    await runTed(two, [party("loman.ro", [tender("2-2026")])], {}, at(1000));
    await runTed(one, [party("loman.ro", [tender("3-2026")])], {}, at(DAY_MS));

    const loman = await company("loman.ro");
    expect((await tenderSignals(loman.id)).map((s) => s.key)).toEqual([
      "tender:ted|1-2026|buyer",
      "tender:ted|2-2026|buyer",
      "tender:ted|3-2026|buyer",
    ]);
    expect(loman.mergeSeq).toBe(3);
  });

  test("a party on an existing company's domain attaches to it", async () => {
    const [existing] = await db
      .insert(companies)
      .values({ domain: "loman.ro", name: "Loman" })
      .returning();
    if (!existing) throw new Error("company not created");
    const src = await tedSource();

    const run = await runTed(src, [party("loman.ro", [tender("1-2026")])]);

    expect(run).toMatchObject({ created: 0, merged: 1 });
    expect((await tenderSignals(existing.id)).map((s) => s.key)).toEqual([
      "tender:ted|1-2026|buyer",
    ]);
    expect((await company("loman.ro")).name).toBe("Loman");
  });

  test("a new tender makes a prospect's fit stale after the pass", async () => {
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.ro", name: "Loman" })
      .returning();
    if (!loman) throw new Error("company not created");
    await db.insert(leads).values({ companyId: loman.id, statusAt: at(-DAY_MS) });
    const [service] = await db
      .insert(services)
      .values({ slug: "mail", name: "Mail", pitch: "p", active: true, activatedAt: ACTIVATED_AT })
      .returning();
    if (!service) throw new Error("service not created");
    await insertFit(db, { companyId: loman.id, serviceId: service.id, mergeSeq: 0 });
    const src = await tedSource();

    await runTed(src, [party("loman.ro", [tender("1-2026")])]);
    const current = () =>
      db
        .select({ staleAt: fits.staleAt })
        .from(fits)
        .where(and(eq(fits.companyId, loman.id), isNull(fits.supersededAt)));
    expect((await current()).map((f) => f.staleAt)).toEqual([null]);

    await drainReevaluations(db, at(1000));

    expect((await current()).map((f) => f.staleAt)).toEqual([at(1000)]);
  });

  test("skipped counts land in dropReasons", async () => {
    const src = await tedSource();

    const run = await runTed(src, [party("loman.ro", [tender("1-2026")])], {
      skipped: { filtered: 3, no_domain: 2, shared_host: 1 },
    });

    expect(run).toMatchObject({
      found: 1,
      dropped: 0,
      dropReasons: { filtered: 3, no_domain: 2, shared_host: 1 },
    });
  });

  test("a capped run leaves cursor_at before the capped parties' notices and the next run admits them", async () => {
    const src = await tedSource("TED", { maxNewPerRun: 1 });
    const capped = party("biff.ro", [
      tender("2-2026", { publishedAt: "2026-11-24T23:00:00.000Z" }),
      tender("1-2026", { publishedAt: "2026-11-19T23:00:00.000Z" }),
    ]);

    const first = await runTed(
      src,
      [party("loman.ro", [tender("3-2026", { publishedAt: "2026-11-28T23:00:00.000Z" })]), capped],
      { cursor: "2026-11-28T23:00:00.000Z" },
    );

    expect(first).toMatchObject({ created: 1, dropReasons: { cap_reached: 1 } });
    expect(await cursorAt(src)).toEqual(new Date("2026-11-19T23:00:00.000Z"));
    const { job, since } = await startRun(src, at(DAY_MS));
    expect(since).toBe("2026-11-18T23:00:00.000Z");
    await completeJob(
      db,
      job,
      { candidates: [capped], cursor: "2026-11-28T23:00:00.000Z" },
      {
        now: at(DAY_MS),
      },
    );
    expect((await tenderSignals((await company("biff.ro")).id)).length).toBe(2);
    expect(await cursorAt(src)).toEqual(new Date("2026-11-28T23:00:00.000Z"));
  });

  test("a TED source's maxNewPerRun set to 5 admits five new companies and caps the rest", async () => {
    const src = await tedSource();
    await updateSource(db, src, { maxNewPerRun: 5 }, t);
    const parties = Array.from({ length: 8 }, (_, i) =>
      party(`party${i}.ro`, [tender(`${i}-2026`)]),
    );

    const run = await runTed(src, parties);

    expect(run).toMatchObject({ created: 5, dropped: 3, dropReasons: { cap_reached: 3 } });
  });

  test("a successful run moves cursor_at; a failed run leaves it and the next payload's since covers the gap", async () => {
    const src = await tedSource();
    await runTed(src, [party("loman.ro", [tender("1-2026")])], {
      cursor: "2026-11-30T23:00:00.000Z",
    });
    expect(await cursorAt(src)).toEqual(new Date("2026-11-30T23:00:00.000Z"));

    const failed = await startRun(src, at(DAY_MS));
    expect(failed.since).toBe("2026-11-29T23:00:00.000Z");
    await fail(db, failed.job.id, failed.job.leaseToken, "TED answered 503", { now: at(DAY_MS) });
    expect(await cursorAt(src)).toEqual(new Date("2026-11-30T23:00:00.000Z"));
    await db.delete(jobs).where(eq(jobs.id, failed.job.id));

    const next = await startRun(src, at(2 * DAY_MS));
    expect(next.since).toBe("2026-11-29T23:00:00.000Z");
  });

  test("a first run's since is 30 days back", async () => {
    const src = await tedSource();

    const { since } = await startRun(src);

    expect(since).toBe(new Date(t.getTime() - 30 * DAY_MS).toISOString());
  });

  test("run now and the scheduler send the same since", async () => {
    const cursor = new Date("2026-11-20T23:00:00.000Z");
    const scheduled = await tedSource("TED scheduled", { enabled: true, cursorAt: cursor });
    const manual = await tedSource("TED manual", { cursorAt: cursor });

    await tick(db, t);
    const manualRun = await runSourceNow(db, manual, t);
    const manualJob = typeof manualRun === "object" ? manualRun?.jobId : undefined;

    const queued = await db.select({ id: jobs.id, payload: jobs.payload }).from(jobs);
    const scheduledJob = queued.find(
      (j) => (j.payload as { sourceId: string }).sourceId === scheduled,
    );
    if (!scheduledJob || !manualJob) throw new Error("runs not queued");
    expect(await sinceOf(scheduledJob.id)).toBe("2026-11-19T23:00:00.000Z");
    expect(await sinceOf(manualJob)).toBe("2026-11-19T23:00:00.000Z");
  });

  test("a yc run's payload carries no since", async () => {
    const [row] = await db
      .insert(sources)
      .values({ kind: "yc", name: "YC", config: {}, filters: DEFAULT_FILTERS })
      .returning({ id: sources.id });
    if (!row) throw new Error("source not created");

    const run = await runSourceNow(db, row.id, t);

    expect(await sinceOf(typeof run === "object" ? (run?.jobId ?? "") : "")).toBeUndefined();
  });
});
