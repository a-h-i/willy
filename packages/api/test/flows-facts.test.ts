import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type OrgData, type Rule, type Service, type Signal } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companyPages,
  enrichSteps,
  flowResults,
  issues,
  jobs,
  ruleResults,
  services,
  signals,
} from "../src/db/schema";
import { landFacts, landSite, mergeFacts, missingKinds } from "../src/flows/facts";
import { issueRecorder, noIssues } from "../src/issues/record";
import { enqueue } from "../src/jobs/queue";
import { sweepSettledFits } from "../src/qualify/sweep";
import { STARTER_RULES } from "../src/services/seed";
import { createWorkerToken } from "../src/workers/tokens";
import { claimFor, completeJob, resetDb, testDb } from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00.000Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(t.getTime() + days * DAY);
const ABOUT = "https://loman.example/about";

const TEAM_OVER_50 = STARTER_RULES["production-readiness"]?.rules ?? [];

function org(fields: Partial<OrgData> = {}, url = ABOUT): OrgData {
  return { url, founders: [], ...fields };
}

const FULL = org({
  numberOfEmployees: { min: 11, max: 50 },
  foundingDate: "2019-03-01",
  addressCountry: "PT",
  addressLocality: "Lisbon",
  founders: ["Willy Loman"],
});

const PAGE_SIGNAL: Signal = {
  step: "pages",
  type: "page",
  value: { kind: "about", title: "About Loman" },
  url: ABOUT,
  strength: "strong",
  observedAt: t.toISOString(),
};

async function createCompany(domain: string, name = "Loman Brothers") {
  const [row] = await db.insert(companies).values({ domain, name }).returning();
  if (!row) throw new Error("company not created");
  return row;
}

async function createService(slug: string, rules: Rule[], llmThreshold = 25) {
  const input: Service = {
    slug,
    name: slug,
    pitch: "",
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 1,
    active: true,
    rules,
    llmThreshold,
  };
  const [row] = await db.insert(services).values(input).returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** Queues, claims and completes an `enrich_pages` job for the domain with this organization data. */
async function completePages(
  domain: string,
  orgData: OrgData[],
  now: Date,
  recorder = noIssues,
): Promise<string> {
  const { id } = await enqueue(
    db,
    "enrich_pages",
    { domain, baseUrl: `https://${domain}/` },
    { now, idempotencyKey: `enrich:pages:${domain}` },
  );
  const claimed = await claimFor(db, workerId, [...JOBS.enrich_pages.requires], 10, 60, { now });
  const job = claimed.find((j) => j.id === id);
  if (!job) throw new Error("pages not claimed");
  const result = {
    signals: [PAGE_SIGNAL],
    pages: [{ url: ABOUT, kind: "about", text: "Loman Brothers sells to New England." }],
    links: { careers: [], github: [] },
    orgData,
  };
  expect(await completeJob(db, job, result, { now, issues: recorder })).toBe("ok");
  return id;
}

async function companyRow(id: string) {
  const [row] = await db.select().from(companies).where(eq(companies.id, id));
  if (!row) throw new Error("company gone");
  return row;
}

async function factSignals(companyId: string) {
  return db
    .select()
    .from(signals)
    .where(and(eq(signals.companyId, companyId), eq(signals.step, "facts")))
    .orderBy(signals.key);
}

const keysOf = async (companyId: string) => (await factSignals(companyId)).map((s) => s.key);

const ctx = { logger: silentLogger, issues: noIssues, afterCommit: () => {} };

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("facts flow: the site tier", () => {
  test("pages completing starts a run and the site tier's facts become signals", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    expect((await companyRow(loman.id)).flowsRunAt).toEqual(t);
    const byKey = Object.fromEntries((await factSignals(loman.id)).map((s) => [s.key, s]));
    expect(Object.keys(byKey).sort()).toEqual([
      "founded:2019",
      "headquarters:pt",
      "leader:willy loman",
      "team_size:50",
    ]);
    expect(byKey["headquarters:pt"]).toMatchObject({
      type: "headquarters",
      strength: "strong",
      url: ABOUT,
      jobId: null,
      observedAt: t,
      value: { country: "PT", city: "Lisbon", provider: "site", sources: [ABOUT] },
    });
    expect(byKey["team_size:50"]?.value).toEqual({
      count: 50,
      min: 11,
      max: 50,
      provider: "site",
      sources: [ABOUT],
    });
    expect(byKey["founded:2019"]?.value).toEqual({
      year: 2019,
      provider: "site",
      sources: [ABOUT],
    });
    expect(byKey["leader:willy loman"]?.value).toEqual({
      name: "Willy Loman",
      role: "founder",
      provider: "site",
      sources: [ABOUT],
    });
    const [stamp] = await db
      .select()
      .from(enrichSteps)
      .where(and(eq(enrichSteps.companyId, loman.id), eq(enrichSteps.step, "facts")));
    expect(stamp?.completedAt).toEqual(t);
    const [site] = await db.select().from(flowResults).where(eq(flowResults.companyId, loman.id));
    expect(site).toMatchObject({ node: "site", jobId: null, landedAt: t });
    expect(await missingKinds(db, loman.id)).toEqual([]);
  });

  test("a second pages completion within 90 days starts no run but re-lands site", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    await completePages("loman.example", [{ ...FULL, foundingDate: "2020" }], at(89));
    expect((await companyRow(loman.id)).flowsRunAt).toEqual(t);
    const keys = await keysOf(loman.id);
    expect(keys).toContain("founded:2020");
    expect(keys).not.toContain("founded:2019");

    await completePages("loman.example", [FULL], at(91));
    expect((await companyRow(loman.id)).flowsRunAt).toEqual(at(91));
  });

  test("a company over 50 people is disqualified when its facts arrive and no fit job is queued", async () => {
    const starter = await createService("starter", TEAM_OVER_50, 0);
    const big = await createCompany("big.example", "Big Loman");
    const small = await createCompany("small.example", "Small Loman");
    await completePages("big.example", [org({ numberOfEmployees: { value: 2000 } })], t);
    await completePages("small.example", [org({ numberOfEmployees: { value: 12 } })], t);

    const [result] = await db.select().from(ruleResults).where(eq(ruleResults.companyId, big.id));
    expect(result).toMatchObject({ serviceId: starter, disqualified: true, passed: false });
    await sweepSettledFits(db, at(1));
    const fitsFor = await db
      .select({ companyId: sql<string>`${jobs.payload}->>'companyId'` })
      .from(jobs)
      .where(eq(jobs.type, "qualify_fit"));
    expect(fitsFor.map((f) => f.companyId)).toEqual([small.id]);
  });

  test("a kind the new run has not found keeps the previous run's value", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    const second = org({ numberOfEmployees: { value: 20 }, addressCountry: "PT" });
    await completePages("loman.example", [second], at(91));

    expect((await companyRow(loman.id)).flowsRunAt).toEqual(at(91));
    const keys = await keysOf(loman.id);
    expect(keys).toContain("founded:2019");
    expect(keys).toContain("team_size:20");
    expect(keys).not.toContain("team_size:50");
  });

  test("a merge with nothing found still stamps facts and evaluates the rules once", async () => {
    const noTeamSize: Rule = {
      id: "no-team-size",
      label: "No team size known",
      kind: "signal",
      filter: 's.type == "team_size"',
      test: { op: "missing", steps: ["facts"] },
      effect: { points: 10 },
    };
    const svc = await createService("quiet", [noTeamSize]);
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [], t);

    expect(await factSignals(loman.id)).toEqual([]);
    const [stamp] = await db
      .select()
      .from(enrichSteps)
      .where(and(eq(enrichSteps.companyId, loman.id), eq(enrichSteps.step, "facts")));
    expect(stamp?.completedAt).toEqual(t);
    const [result] = await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman.id));
    expect(result).toMatchObject({ serviceId: svc, score: 10 });
    expect(await missingKinds(db, loman.id)).toEqual(["team_size", "headquarters", "founded"]);
  });

  test("a same-value re-landing keeps the signal rows and lastEnrichedAt, and the next merge is same", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);
    const before = await factSignals(loman.id);

    const later = new Date(t.getTime() + 3_600_000);
    const outcome = await db.transaction(async (tx) => {
      await landSite(tx, loman, later, ctx);
      return mergeFacts(tx, loman, later, ctx);
    });

    expect(outcome).toBe("same");
    expect((await companyRow(loman.id)).lastEnrichedAt).toEqual(t);
    const after = await factSignals(loman.id);
    expect(after.map((s) => [s.id, s.key, s.value])).toEqual(
      before.map((s) => [s.id, s.key, s.value]),
    );
  });

  test("a leader re-landing with stray spaces comes out same, not changed", async () => {
    const loman = await createCompany("loman.example");
    const leader = (name: string) => ({
      kind: "leader" as const,
      value: { name, role: "ceo" as const },
      sources: [{ url: ABOUT }],
      jobId: null,
    });
    const data = { findings: [leader("Willy Loman"), leader(" Willy Loman ")] };
    await db.transaction((tx) => landFacts(tx, loman, "wikidata", data, null, t, ctx));

    const outcome = await db.transaction((tx) => mergeFacts(tx, loman, t, ctx));

    expect(outcome).toBe("same");
    expect(await keysOf(loman.id)).toEqual(["leader:willy loman"]);
  });

  test("a published range 11–50 is not over 50 and 51–200 is", async () => {
    await createService("starter", TEAM_OVER_50);
    const small = await createCompany("small.example");
    const big = await createCompany("big.example");
    await completePages("small.example", [org({ numberOfEmployees: { min: 11, max: 50 } })], t);
    await completePages("big.example", [org({ numberOfEmployees: { min: 51, max: 200 } })], t);

    const disqualified = async (id: string) =>
      (await db.select().from(ruleResults).where(eq(ruleResults.companyId, id)))[0]?.disqualified;
    expect(await disqualified(small.id)).toBe(false);
    expect(await disqualified(big.id)).toBe(true);
    expect(await keysOf(big.id)).toEqual(["team_size:200"]);
  });

  test("a country name that maps to no code is dropped", async () => {
    const loman = await createCompany("loman.example");
    await completePages(
      "loman.example",
      [org({ addressCountry: "Atlantis", foundingDate: "1949" })],
      t,
    );

    expect(await keysOf(loman.id)).toEqual(["founded:1949"]);
    expect(await missingKinds(db, loman.id)).toEqual(["team_size", "headquarters"]);
  });
});

describe("facts flow: a failing follow-up", () => {
  afterEach(async () => {
    await db.execute(sql`DROP TRIGGER IF EXISTS willy_test_fault ON companies`);
    await db.execute(sql`DROP FUNCTION IF EXISTS willy_test_fault()`);
  });

  test("a follow-up that throws leaves the pages job done with its result, pages and signals stored, and records one Issue naming the company and the step", async () => {
    await db.execute(sql`CREATE OR REPLACE FUNCTION willy_test_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault starting a run'; END $$`);
    await db.execute(sql`CREATE TRIGGER willy_test_fault BEFORE UPDATE OF flows_run_at ON companies
      FOR EACH ROW WHEN (NEW.domain = 'fault.example') EXECUTE FUNCTION willy_test_fault()`);
    const recorder = issueRecorder(db, silentLogger, () => t);
    const fault = await createCompany("fault.example");

    const jobId = await completePages("fault.example", [FULL], t, recorder);

    const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.status).toBe("done");
    expect(job?.result).toMatchObject({ orgData: [FULL] });
    const pages = await db.select().from(companyPages).where(eq(companyPages.companyId, fault.id));
    expect(pages.map((p) => p.url)).toEqual([ABOUT]);
    const stored = await db.select().from(signals).where(eq(signals.companyId, fault.id));
    expect(stored.map((s) => s.type)).toEqual(["page"]);
    const row = await companyRow(fault.id);
    expect(row.flowsRunAt).toBeNull();
    expect(row.siteData).toEqual({ orgData: [FULL] });
    const recorded = await db.select().from(issues);
    expect(recorded).toMatchObject([
      {
        source: "api",
        kind: "follow_up_failed",
        detail: { domain: "fault.example", step: "pages" },
        count: 1,
      },
    ]);

    await completePages("fault.example", [FULL], at(1), recorder);
    expect(await db.select({ count: issues.count }).from(issues)).toEqual([{ count: 2 }]);
  });
});
