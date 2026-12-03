import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type OrgData } from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import { backfillArgs } from "../src/cli/m6-backfill";
import type { Db } from "../src/db/client";
import {
  companies,
  companyPages,
  enrichSteps,
  flowResults,
  flowRuns,
  issues,
  jobs,
  reevaluations,
  signals,
} from "../src/db/schema";
import { backfillRuns, countUnstarted } from "../src/flows/backfill";
import { enqueueStep } from "../src/flows/enqueue";
import { acceptSite } from "../src/flows/facts";
import { complete } from "../src/jobs/queue";
import { createWorkerToken } from "../src/workers/tokens";
import {
  applierOf,
  claimFor,
  completeJob,
  drainReevaluations,
  heldTransaction,
  lockWaits,
  queueCrawl,
  resetDb,
  testDb,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00.000Z");
const at = (minutes: number) => new Date(t.getTime() + minutes * 60_000);
const ABOUT = "https://loman.example/about";

const FULL: OrgData = {
  url: ABOUT,
  numberOfEmployees: { min: 11, max: 50 },
  foundingDate: "2019-03-01",
  addressCountry: "PT",
  founders: ["Willy Loman"],
};

/** A company enriched before facts runs existed: optionally stamped past `pages`, with no run and no site data. */
async function enrichedCompany(domain: string, pastPages = true) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: `Loman ${domain}` })
    .returning();
  if (!row) throw new Error("company not created");
  if (pastPages) {
    await db.insert(enrichSteps).values({ companyId: row.id, step: "pages", completedAt: at(-60) });
  }
  return row;
}

const signalTypes = async (companyId: string) =>
  (
    await db
      .select({ type: signals.type })
      .from(signals)
      .where(and(eq(signals.companyId, companyId), eq(signals.step, "facts")))
  ).map((r) => r.type);

/** The company's facts run start, or null without a run. */
async function runStart(companyId: string) {
  const [row] = await db.select().from(flowRuns).where(eq(flowRuns.companyId, companyId));
  return row?.startedAt ?? null;
}

const stepJobs = (node: string) =>
  db.select().from(jobs).where(eq(jobs.flowNode, node)).orderBy(jobs.idempotencyKey);

const stepKeys = async (node: string) => (await stepJobs(node)).map((j) => j.idempotencyKey);

/** Queues and claims an `enrich_pages` job for the domain. */
async function claimPages(domain: string, now: Date) {
  await queueCrawl(db, domain, now);
  const [job] = await claimFor(db, workerId, [...JOBS.enrich_pages.requires], 1, 60, { now });
  if (!job) throw new Error("pages not claimed");
  return job;
}

const pagesResult = (orgData: OrgData[]) => ({
  signals: [],
  pages: [{ url: ABOUT, kind: "about", text: "Loman Brothers sells to New England." }],
  links: { careers: [], github: [] },
  orgData,
});

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("backfill: facts runs for companies enriched before them", () => {
  test("it starts a run for a company past pages and none for one without pages", async () => {
    const past = await enrichedCompany("loman.example");
    const fresh = await enrichedCompany("biff.example", false);

    expect(await backfillRuns(db, t, 10)).toEqual({ started: 1, failed: 0, remaining: 0 });

    expect(await runStart(past.id)).toEqual(t);
    expect(await runStart(fresh.id)).toBeNull();
    expect(await stepJobs("wikidata")).toMatchObject([
      { status: "queued", companyId: past.id, idempotencyKey: "flow:wikidata:loman.example" },
    ]);
    expect(await stepKeys("search")).toEqual(["flow:search:loman.example"]);
  });

  test("the backfill starts a run, lands site and marks the company", async () => {
    const loman = await enrichedCompany("loman.example");
    await db.insert(flowResults).values({
      companyId: loman.id,
      node: "site",
      data: { findings: acceptSite([FULL]), feeds: [] },
      jobId: null,
      landedAt: at(-1),
    });

    expect(await backfillRuns(db, t, 10)).toMatchObject({ started: 1 });

    expect(await runStart(loman.id)).toEqual(t);
    const [site] = await db
      .select({ landedAt: flowResults.landedAt })
      .from(flowResults)
      .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "site")));
    expect(site?.landedAt).toEqual(t);
    const [mark] = await db
      .select()
      .from(reevaluations)
      .where(eq(reevaluations.companyId, loman.id));
    expect(mark).toMatchObject({ requested: 1, done: 0, mergeAt: 1 });
    expect(await signalTypes(loman.id)).toEqual([]);

    await drainReevaluations(db, t);
    expect(await signalTypes(loman.id)).toContain("team_size");
  });

  test("it stops at the limit, in domain order", async () => {
    await enrichedCompany("happy.example");
    await enrichedCompany("biff.example");
    await enrichedCompany("charley.example");

    expect(await backfillRuns(db, t, 2)).toEqual({ started: 2, failed: 0, remaining: 1 });

    expect(await stepKeys("wikidata")).toEqual([
      "flow:wikidata:biff.example",
      "flow:wikidata:charley.example",
    ]);
    expect(await backfillRuns(db, t, 2)).toEqual({ started: 1, failed: 0, remaining: 0 });
    expect(await stepKeys("wikidata")).toContain("flow:wikidata:happy.example");
  });

  test("a second pass starts nothing", async () => {
    const loman = await enrichedCompany("loman.example");
    await backfillRuns(db, t, 10);

    expect(await backfillRuns(db, at(1), 10)).toEqual({ started: 0, failed: 0, remaining: 0 });

    expect(await runStart(loman.id)).toEqual(t);
    expect(await stepKeys("wikidata")).toEqual(["flow:wikidata:loman.example"]);
    expect(await stepKeys("search")).toEqual(["flow:search:loman.example"]);
  });

  test("the backfill counts and starts only companies past pages without a run", async () => {
    const biff = await enrichedCompany("biff.example");
    await db.insert(flowRuns).values({ companyId: biff.id, startedAt: at(-60) });
    const happy = await enrichedCompany("happy.example");
    const fresh = await enrichedCompany("fresh.example", false);

    expect(await countUnstarted(db)).toBe(1);
    expect(await backfillRuns(db, t, 10)).toEqual({ started: 1, failed: 0, remaining: 0 });

    expect(await runStart(biff.id)).toEqual(at(-60));
    expect(await runStart(happy.id)).toEqual(t);
    expect(await runStart(fresh.id)).toBeNull();
    expect(await countUnstarted(db)).toBe(0);
  });

  test("a company that already has a run is left alone", async () => {
    const loman = await enrichedCompany("loman.example");
    await db.insert(flowRuns).values({ companyId: loman.id, startedAt: at(-60) });

    expect(await backfillRuns(db, t, 10)).toEqual({ started: 0, failed: 0, remaining: 0 });

    expect(await stepJobs("wikidata")).toEqual([]);
  });

  test("a backfilled company's next pages completion fills its site facts without a new run", async () => {
    const loman = await enrichedCompany("loman.example");
    await backfillRuns(db, t, 10);
    const pages = await claimPages("loman.example", at(5));

    expect(await completeJob(db, pages, pagesResult([FULL]), { now: at(5) })).toBe("ok");
    await drainReevaluations(db, at(5));

    expect(await runStart(loman.id)).toEqual(t);
    const keys = (
      await db
        .select({ key: signals.key })
        .from(signals)
        .where(and(eq(signals.companyId, loman.id), eq(signals.step, "facts")))
        .orderBy(signals.key)
    ).map((s) => s.key);
    expect(keys).toEqual(["founded:2019", "headquarters:pt", "leader:willy loman", "team_size:50"]);
    expect(await stepKeys("wikidata")).toEqual(["flow:wikidata:loman.example"]);
  });

  test("a company whose run fails is recorded as an Issue and does not block the ones after it", async () => {
    const biff = await enrichedCompany("biff.example");
    await db.insert(flowResults).values({
      companyId: biff.id,
      node: "site",
      data: { findings: [], feeds: 5 },
      jobId: null,
      landedAt: at(-1),
    });
    const charley = await enrichedCompany("charley.example");
    const happy = await enrichedCompany("happy.example");

    expect(await backfillRuns(db, t, 2)).toEqual({ started: 1, failed: 1, remaining: 2 });

    expect(await runStart(biff.id)).toBeNull();
    expect(await stepJobs("wikidata")).toMatchObject([{ companyId: charley.id }]);
    const recorded = await db.select().from(issues).where(eq(issues.kind, "backfill_failed"));
    expect(recorded).toMatchObject([{ level: "error", detail: { domain: "biff.example" } }]);

    expect(await backfillRuns(db, t, 2)).toEqual({ started: 1, failed: 1, remaining: 1 });
    expect(await runStart(happy.id)).toEqual(t);
  });

  test("with a backfilled step and a live step both due, the live one is claimed first", async () => {
    await enrichedCompany("biff.example");
    await backfillRuns(db, t, 10);
    const live = await enrichedCompany("loman.example", false);
    const pages = await claimPages("loman.example", at(1));
    expect(await completeJob(db, pages, pagesResult([]), { now: at(1) })).toBe("ok");

    const [first] = await claimFor(db, workerId, [...JOBS.wikidata_lookup.requires], 1, 60, {
      now: at(2),
    });

    expect(first?.payload).toEqual({ domain: live.domain });
  });

  test("a pages completion that started the run first makes the backfill skip it, with its steps queued once", async () => {
    const loman = await enrichedCompany("loman.example");
    const pages = await claimPages("loman.example", t);
    const hold = sql`SELECT pg_advisory_xact_lock(7012)`;
    const gate = await heldTransaction(db, (tx) => tx.execute(hold));
    const crawl = applierOf("enrich_pages");
    const pagesDone = complete(
      db,
      pages.id,
      pages.leaseToken,
      pagesResult([FULL]),
      async (tx, job, now) => {
        await crawl(tx, job, now);
        await tx.execute(hold);
      },
      { now: t },
    );
    await lockWaits(db, 1, pagesDone);

    const backfill = backfillRuns(db, at(1), 10);
    await lockWaits(db, 2, backfill);
    gate.release();
    await gate.done;

    expect(await pagesDone).toBe("ok");
    expect((await backfill).started).toBe(0);
    expect(await runStart(loman.id)).toEqual(t);
    expect(await stepKeys("wikidata")).toEqual(["flow:wikidata:loman.example"]);
    expect(await stepKeys("search")).toEqual(["flow:search:loman.example"]);
  }, 15_000);

  test("a pages completion arriving while the backfill starts a run waits for it and starts no second run", async () => {
    // The gate's uncommitted same-key step stands in for the backfill blocked inside its own insert.
    const loman = await enrichedCompany("loman.example");
    const pages = await claimPages("loman.example", at(1));
    const gate = await heldTransaction(db, (tx) =>
      enqueueStep(tx, loman, "wikidata", "wikidata_lookup", { domain: loman.domain }, t),
    );
    const backfill = backfillRuns(db, t, 10);
    await lockWaits(db, 1, backfill);

    const pagesDone = completeJob(db, pages, pagesResult([FULL]), { now: at(1) });
    await lockWaits(db, 2, pagesDone);
    gate.release();
    await gate.done;

    expect((await backfill).started).toBe(1);
    expect(await pagesDone).toBe("ok");
    expect(await runStart(loman.id)).toEqual(t);
    expect(await stepKeys("wikidata")).toEqual(["flow:wikidata:loman.example"]);
    expect(await stepKeys("search")).toEqual(["flow:search:loman.example"]);
    const [site] = await db
      .select({ url: companyPages.url })
      .from(companyPages)
      .where(eq(companyPages.companyId, loman.id));
    expect(site?.url).toBe(ABOUT);
  }, 15_000);
  test("a crawl landing site while the backfill starts the same company's run does not deadlock", async () => {
    const loman = await enrichedCompany("loman.example");
    await db
      .insert(flowResults)
      .values({ companyId: loman.id, node: "site", data: {}, landedAt: at(-60) });
    const pages = await claimPages("loman.example", at(1));
    // The gate's uncommitted subdomains step parks the crawl after it stored site, before it starts the run.
    const gate = await heldTransaction(db, (tx) =>
      enqueueStep(tx, loman, "enrich_subdomains", "enrich_subdomains", { domain: loman.domain }, t),
    );
    const pagesDone = completeJob(db, pages, pagesResult([FULL]), { now: at(1) });
    await lockWaits(db, 1, pagesDone);

    const backfill = backfillRuns(db, t, 10);
    await lockWaits(db, 2, backfill);
    gate.release();
    await gate.done;

    expect(await pagesDone).toBe("ok");
    expect(await backfill).toEqual({ started: 0, failed: 0, remaining: 0 });
    expect(await runStart(loman.id)).toEqual(at(1));
  }, 15_000);
});

describe("backfill: the command line", () => {
  test("runs takes a positive whole --limit", () => {
    expect(backfillArgs(["runs", "--limit", "25"])).toEqual({ command: "runs", limit: 25 });
    expect(backfillArgs(["--", "runs", "--limit", "1"])).toEqual({ command: "runs", limit: 1 });
  });

  test("a missing, zero or non-numeric --limit, or another command, is refused", () => {
    expect(backfillArgs(["runs"])).toBeNull();
    expect(backfillArgs(["runs", "--limit"])).toBeNull();
    expect(backfillArgs(["runs", "--limit", "0"])).toBeNull();
    expect(backfillArgs(["runs", "--limit", "ten"])).toBeNull();
    expect(backfillArgs(["runs", "--limit", "2.5"])).toBeNull();
    expect(backfillArgs(["signals", "--limit", "5"])).toBeNull();
  });
});
