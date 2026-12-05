import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as shared from "@willy/shared";
import {
  companySearchQuery,
  FACTS_OUTPUT_SCHEMA,
  factsPrompt,
  JOBS,
  type OrgData,
  type Rule,
  type Service,
  type Signal,
  type WebSearchResult,
  type WikidataLookupResult,
} from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, eq, inArray, sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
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
  ruleResults,
  services,
  settings,
  signals,
  workerSessions,
} from "../src/db/schema";
import {
  acceptWikidata,
  landSearch,
  mergeFacts,
  missingKinds,
  startFacts,
} from "../src/flows/facts";
import { loadResults, putResult } from "../src/flows/results";
import { type IssueRecorder, issueRecorder, noIssues } from "../src/issues/record";
import { complete } from "../src/jobs/queue";
import { sweepSettledFits } from "../src/qualify/sweep";
import { requestReevaluation } from "../src/reevaluation/mark";
import { STARTER_RULES } from "../src/services/seed";
import { putLlmSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  applierOf,
  claimFor,
  completeJob,
  drainReevaluations,
  heldTransaction,
  lockWaits,
  queueCrawl,
  resetDb,
  sessionFor,
  testApp,
  testDb,
  whileCompanyHeld,
  workerApi,
} from "./helpers";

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
  const [row] = await db
    .insert(services)
    .values({ ...input, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** Queues and claims an `enrich_pages` job for the domain. */
async function claimPages(domain: string, now: Date) {
  await queueCrawl(db, domain, now);
  const claimed = await claimFor(db, workerId, [...JOBS.enrich_pages.requires], 10, 60, { now });
  const job = claimed.find((j) => j.type === "enrich_pages");
  if (!job) throw new Error("pages not claimed");
  return job;
}

const pagesResult = (orgData: OrgData[]) => ({
  signals: [PAGE_SIGNAL],
  pages: [{ url: ABOUT, kind: "about", text: "Loman Brothers sells to New England." }],
  links: { careers: [], github: [] },
  orgData,
});

/** Queues, claims and completes an `enrich_pages` job for the domain with this organization data, then runs the re-evaluation. */
async function completePages(
  domain: string,
  orgData: OrgData[],
  now: Date,
  recorder = noIssues,
): Promise<string> {
  const job = await claimPages(domain, now);
  expect(await completeJob(db, job, pagesResult(orgData), { now, issues: recorder })).toBe("ok");
  await drainReevaluations(db, now, recorder);
  return job.id;
}

type WikidataItem = NonNullable<WikidataLookupResult["item"]>;

const wikidata = (fields: Partial<WikidataItem> = {}): WikidataLookupResult => ({
  item: { id: "Q4242", leaders: [], ...fields },
});

/** Claims the queued `wikidata_lookup` step. */
async function claimWikidata(now: Date) {
  const [job] = await claimFor(db, workerId, [...JOBS.wikidata_lookup.requires], 1, 60, { now });
  if (!job) throw new Error("wikidata step not claimed");
  return job;
}

/** Claims and completes the queued `wikidata_lookup` step with this result, then runs the re-evaluation. */
async function completeWikidata(
  result: WikidataLookupResult,
  now: Date,
  recorder: IssueRecorder = noIssues,
): Promise<string> {
  const job = await claimWikidata(now);
  expect(await completeJob(db, job, result, { now, issues: recorder })).toBe("ok");
  await drainReevaluations(db, now, recorder);
  return job.id;
}

type SearchHit = WebSearchResult["results"][number];

const hit = (url: string, score = 0.5): SearchHit => ({
  url,
  title: `About ${url}`,
  snippet: `Loman Brothers at ${url}`,
  text: `Loman Brothers employs 85 people. ${url}`,
  score,
});

/** Claims the queued `web_search` step. */
async function claimSearch(now: Date) {
  const [job] = await claimFor(db, workerId, [...JOBS.web_search.requires], 1, 60, { now });
  if (!job) throw new Error("search step not claimed");
  return job;
}

/** Claims and completes the queued `web_search` step with these results, then runs the re-evaluation. */
async function completeSearch(results: SearchHit[], now: Date): Promise<string> {
  const job = await claimSearch(now);
  expect(await completeJob(db, job, { results, credits: 1 }, { now })).toBe("ok");
  await drainReevaluations(db, now);
  return job.id;
}

async function pagesOf(companyId: string) {
  return db
    .select()
    .from(companyPages)
    .where(eq(companyPages.companyId, companyId))
    .orderBy(companyPages.url);
}

const stepJobs = () => db.select().from(jobs).where(eq(jobs.type, "wikidata_lookup"));

/** The company's facts run start, or null without a run. */
async function runStart(companyId: string) {
  const [row] = await db.select().from(flowRuns).where(eq(flowRuns.companyId, companyId));
  return row?.startedAt ?? null;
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

describe("facts flow: the run start", () => {
  const start = (companyId: string, now: Date) =>
    db.transaction((tx) => startFacts(tx, { id: companyId }, now));

  test("a first pages completion starts a run", async () => {
    const loman = await createCompany("loman.example");

    expect(await start(loman.id, t)).toBe(true);

    expect(await runStart(loman.id)).toEqual(t);
  });

  test("a second start within 90 days starts none and one after 91 days moves started_at", async () => {
    const loman = await createCompany("loman.example");
    await start(loman.id, t);

    expect(await start(loman.id, at(89))).toBe(false);
    expect(await runStart(loman.id)).toEqual(t);

    expect(await start(loman.id, at(91))).toBe(true);
    expect(await runStart(loman.id)).toEqual(at(91));
  });

  test("two starts at once start one run", async () => {
    const loman = await createCompany("loman.example");

    const started = await Promise.all([start(loman.id, t), start(loman.id, t)]);

    expect(started.filter(Boolean)).toHaveLength(1);
    expect(await runStart(loman.id)).toEqual(t);
  });

  test("a result landed before the run start is not current", async () => {
    const loman = await createCompany("loman.example");
    await db.transaction(async (tx) => {
      await putResult(tx, loman.id, "wikidata", { item: null }, null, t);
      await putResult(tx, loman.id, "site", { orgData: [] }, null, at(2));
    });
    const current = async () =>
      (await loadResults(db, loman.id, ["wikidata", "site"])).map((r) => [r.node, r.current]);
    expect(await current()).toEqual([
      ["wikidata", false],
      ["site", false],
    ]);

    await start(loman.id, at(1));

    expect(await current()).toEqual([
      ["wikidata", false],
      ["site", true],
    ]);
  });
});

describe("facts flow: the site tier", () => {
  test("a pages result whose organization locality ends in half a surrogate pair completes", async () => {
    const loman = await createCompany("loman.example");
    const half = `Lisbon${"\ud83d"}`;
    const job = await claimPages("loman.example", t);
    const result = pagesResult([org({ addressLocality: half })]);
    expect(await completeJob(db, job, result, { now: t })).toBe("ok");
    expect(await runStart(loman.id)).toEqual(t);
  });

  test("pages completing starts a run and the site tier's facts become signals", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    expect(await runStart(loman.id)).toEqual(t);
    const byKey = Object.fromEntries((await factSignals(loman.id)).map((s) => [s.key, s]));
    expect(Object.keys(byKey).sort()).toEqual([
      "founded:2019",
      "headquarters:pt",
      "leader:willy loman",
      "team_size:50",
    ]);
    expect(byKey["headquarters:pt"]).toEqual(
      expect.objectContaining({
        type: "headquarters",
        strength: "strong",
        url: ABOUT,
        jobId: null,
        observedAt: t,
        value: { country: "PT", city: "Lisbon", provider: "site", sources: [ABOUT] },
      }),
    );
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
    expect(site).toEqual(expect.objectContaining({ node: "site", jobId: null, landedAt: t }));
    expect(await missingKinds(db, loman.id)).toEqual([]);
  });

  test("JSON-LD knowsAbout, naics and description and the home page's meta tags land in the site row's keywords", async () => {
    const loman = await createCompany("loman.example");
    const job = await claimPages("loman.example", t);
    const described = org({
      description: "Freight forwarding for New England.",
      keywords: ["haulage"],
      knowsAbout: ["Cold chain", "customs"],
      naics: "488510",
      isicV4: "5229",
    });
    const result = {
      ...pagesResult([described, org({ knowsAbout: ["Customs", "x"] })]),
      siteMeta: {
        description: "Loman moves freight.",
        ogDescription: "Loman moves freight.",
        keywords: ["Haulage", "  road   transport "],
      },
    };

    expect(await completeJob(db, job, result, { now: t })).toBe("ok");

    const [site] = await db
      .select()
      .from(flowResults)
      .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "site")));
    expect(site?.data).toMatchObject({
      findings: [],
      keywords: [
        "Freight forwarding for New England.",
        "haulage",
        "Cold chain",
        "customs",
        "488510",
        "5229",
        "Loman moves freight.",
        "road transport",
      ],
    });
  });

  test("a second pages completion within 90 days starts no run but re-lands site", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    await completePages("loman.example", [{ ...FULL, foundingDate: "2020" }], at(89));
    expect(await runStart(loman.id)).toEqual(t);
    const keys = await keysOf(loman.id);
    expect(keys).toContain("founded:2020");
    expect(keys).not.toContain("founded:2019");

    await completePages("loman.example", [FULL], at(91));
    expect(await runStart(loman.id)).toEqual(at(91));
  });

  test("a company over 50 people is disqualified when its facts arrive and no fit job is queued", async () => {
    const starter = await createService("starter", TEAM_OVER_50, 0);
    const big = await createCompany("big.example", "Big Loman");
    const small = await createCompany("small.example", "Small Loman");
    await completePages("big.example", [org({ numberOfEmployees: { value: 2000 } })], t);
    await completePages("small.example", [org({ numberOfEmployees: { value: 12 } })], t);

    const [result] = await db.select().from(ruleResults).where(eq(ruleResults.companyId, big.id));
    expect(result).toMatchObject({ serviceId: starter, disqualified: true, passed: false });
    await db
      .update(jobs)
      .set({ status: "failed" })
      .where(inArray(jobs.flowNode, [...shared.FACTS_NODES]));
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

    expect(await runStart(loman.id)).toEqual(at(91));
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

  test("the first search landing evaluates the rules that check the search step", async () => {
    const noTeamSize: Rule = {
      id: "no-team-size",
      label: "No team size known",
      kind: "signal",
      filter: 's.type == "team_size"',
      test: { op: "missing", steps: ["search"] },
      effect: { points: 10 },
    };
    const svc = await createService("quiet", [noTeamSize]);
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [], t);
    await completeSearch([hit("https://directory.example/loman", 0.9)], at(1));

    const [result] = await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman.id));
    expect(result).toMatchObject({ serviceId: svc, score: 10 });
  });

  test("a same-value re-landing keeps the signal rows and lastEnrichedAt, and the next merge is same", async () => {
    const loman = await createCompany("loman.example");
    const site = org({ addressCountry: "PT", foundingDate: "2019", founders: ["Willy Loman"] });
    await completePages("loman.example", [site], t);
    const before = await factSignals(loman.id);

    const later = new Date(t.getTime() + 3_600_000);
    const outcome = await db.transaction(async (tx) => {
      await tx
        .update(flowResults)
        .set({ landedAt: later })
        .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "site")));
      await mergeFacts(tx, loman, later, ctx);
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
    await db.transaction(async (tx) => {
      await putResult(tx, loman.id, "wikidata", data, null, t);
      await mergeFacts(tx, loman, t, ctx);
    });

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

describe("facts flow: the wikidata step", () => {
  test("a run queues one wikidata step tagged with its node and company", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);
    await completePages("loman.example", [FULL], at(1));

    expect(await stepJobs()).toMatchObject([
      {
        status: "queued",
        flowNode: "wikidata",
        companyId: loman.id,
        idempotencyKey: "flow:wikidata:loman.example",
        priority: 0,
        maxAttempts: 3,
        payload: { domain: "loman.example" },
      },
    ]);
  });

  test("wikidata landing merges by precedence", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    const jobId = await completeWikidata(
      wikidata({ hqCountry: "US", inception: "1949-02-10T00:00:00Z" }),
      at(1),
    );

    const byKey = Object.fromEntries((await factSignals(loman.id)).map((s) => [s.key, s]));
    expect(Object.keys(byKey).sort()).toEqual([
      "founded:1949",
      "headquarters:us",
      "leader:willy loman",
      "team_size:50",
    ]);
    expect(byKey["headquarters:us"]).toMatchObject({
      jobId,
      url: "https://www.wikidata.org/wiki/Q4242",
      value: { country: "US", provider: "wikidata" },
    });
    expect(byKey["team_size:50"]?.value).toMatchObject({ provider: "site" });
  });

  test("wikidata P452 labels land in the wikidata row's keywords", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    await completeWikidata(
      wikidata({ industries: ["logistics", " Logistics ", "transport"] }),
      at(1),
    );

    const [row] = await db
      .select()
      .from(flowResults)
      .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "wikidata")));
    expect(row?.data).toMatchObject({ findings: [], keywords: ["logistics", "transport"] });
  });

  test("wikidata confirming site's value is a provenance change, not a changed merge", async () => {
    const loman = await createCompany("loman.example");
    const site = org({ addressCountry: "PT", foundingDate: "2019", founders: ["Willy Loman"] });
    await completePages("loman.example", [site], t);
    const before = await factSignals(loman.id);

    const jobId = await completeWikidata(
      wikidata({ hqCountry: "PT", inception: "2019-03-01T00:00:00Z" }),
      at(1),
    );

    expect((await companyRow(loman.id)).lastEnrichedAt).toEqual(t);
    const after = await factSignals(loman.id);
    expect(after.map((s) => [s.id, s.key])).toEqual(before.map((s) => [s.id, s.key]));
    const hq = after.find((s) => s.key === "headquarters:pt");
    expect(hq).toMatchObject({ jobId, value: { country: "PT", provider: "wikidata" } });
  });

  test("the pages applier starts a run while that company's wikidata step completes and neither aborts", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [], at(-91));
    const step = await claimWikidata(t);
    const pages = await claimPages("loman.example", t);
    const hold = sql`SELECT pg_advisory_xact_lock(7007)`;
    const gate = await heldTransaction(db, (tx) => tx.execute(hold));
    const applyStep = applierOf("wikidata_lookup");
    const stepDone = complete(
      db,
      step.id,
      step.leaseToken,
      wikidata({ hqCountry: "US" }),
      async (tx, job, now) => {
        await tx.execute(hold);
        await applyStep(tx, job, now);
      },
      { now: t },
    );
    await lockWaits(db, 1, stepDone);

    const pagesDone = completeJob(db, pages, pagesResult([FULL]), { now: t });
    await Promise.race([pagesDone.catch(() => {}), Bun.sleep(5_000)]);
    gate.release();
    await gate.done;

    expect(await Promise.all([stepDone, pagesDone])).toEqual(["ok", "ok"]);
    await drainReevaluations(db, t);
    expect(await runStart(loman.id)).toEqual(t);
    expect(await keysOf(loman.id)).toContain("headquarters:us");
  }, 15_000);

  test("a step whose company was deleted completes without effect", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [], t);
    const step = await claimWikidata(at(1));
    await db.delete(companies).where(eq(companies.id, loman.id));

    expect(await completeJob(db, step, wikidata({ hqCountry: "US" }), { now: at(1) })).toBe("ok");

    expect((await stepJobs()).map((j) => j.status)).toEqual(["done"]);
    expect(await db.select().from(flowResults)).toEqual([]);
  });

  test("an inception that is not a year from 1800 to 2100 is dropped", () => {
    const source = [{ url: "https://www.wikidata.org/wiki/Q4242" }];
    expect(acceptWikidata(wikidata({ inception: "1700-01-01T00:00:00Z" }))).toEqual([]);
    expect(acceptWikidata(wikidata({ inception: "-0500-01-01T00:00:00Z" }))).toEqual([]);
    expect(
      acceptWikidata(
        wikidata({
          inception: "2003-06-20T00:00:00Z",
          employees: 0,
          leaders: [{ name: "Willy Loman", role: "founder" }],
        }),
      ),
    ).toEqual([
      { kind: "founded", value: { year: 2003 }, sources: source, jobId: null },
      {
        kind: "leader",
        value: { name: "Willy Loman", role: "founder" },
        sources: source,
        jobId: null,
      },
    ]);
    expect(acceptWikidata({ item: null })).toEqual([]);
  });
});

describe("facts flow: the search step", () => {
  test("a run queues the search step with the company query", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    const queued = await db.select().from(jobs).where(eq(jobs.type, "web_search"));
    expect(queued).toMatchObject([
      {
        status: "queued",
        flowNode: "search",
        companyId: loman.id,
        idempotencyKey: "flow:search:loman.example",
        priority: 0,
        maxAttempts: 3,
        payload: {
          query: '"Loman Brothers" loman.example company employees headquarters founded',
          maxResults: 5,
          excludeDomains: ["loman.example"],
        },
      },
    ]);
    expect(queued[0]?.requires).toContain("search:web");
  });

  test("a 300-character name with quotes is cut first so the query keeps its domain and words within 111", () => {
    const query = companySearchQuery(
      `"Loman" ${"Brothers ".repeat(33)}`.slice(0, 300),
      "loman.example",
    );
    expect(query.length).toBeLessThanOrEqual(111);
    expect(query.endsWith('" loman.example company employees headquarters founded')).toBe(true);
    expect(companySearchQuery('Biff "the" Loman', "b.example")).toBe(
      '"Biff the Loman" b.example company employees headquarters founded',
    );
  });

  test("a name with an emoji at the cut keeps the pair whole", () => {
    const words = " loman.example company employees headquarters founded";
    const room = 111 - words.length - 2;
    const query = companySearchQuery(`${"W".repeat(room - 1)}\u{1F4BC} Loman`, "loman.example");
    expect(query.isWellFormed()).toBe(true);
    expect(query).toBe(`"${"W".repeat(room - 1)}"${words}`);
  });

  test("a domain too long to leave room for the name gives the words cut to 111 without quotes", () => {
    const query = companySearchQuery("Loman Brothers", `${"d".repeat(112)}.example`);
    expect(query.length).toBeLessThanOrEqual(111);
    expect(query.startsWith('"')).toBe(false);
    expect(query.startsWith("ddd")).toBe(true);
  });

  test("search landing stores at most 10 search pages of kind search, stamps search and keeps site pages", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);
    const results = Array.from({ length: 10 }, (_, i) => hit(`https://dir${i}.example/loman`));

    const jobId = await completeSearch(results, at(1));

    const pages = await pagesOf(loman.id);
    expect(pages.filter((p) => p.source === "site").map((p) => p.url)).toEqual([ABOUT]);
    const found = pages.filter((p) => p.source === "search");
    expect(found).toHaveLength(10);
    expect(found[0]).toEqual(
      expect.objectContaining({
        url: "https://dir0.example/loman",
        kind: "search",
        purpose: "company",
        title: "About https://dir0.example/loman",
        snippet: "Loman Brothers at https://dir0.example/loman",
        text: "Loman Brothers employs 85 people. https://dir0.example/loman",
        score: 0.5,
        fetchedAt: at(1),
      }),
    );
    const [stamp] = await db
      .select()
      .from(enrichSteps)
      .where(and(eq(enrichSteps.companyId, loman.id), eq(enrichSteps.step, "search")));
    expect(stamp?.completedAt).toEqual(at(1));
    const [row] = await db
      .select()
      .from(flowResults)
      .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "search")));
    expect(row).toEqual(expect.objectContaining({ data: { pages: 10 }, jobId, landedAt: at(1) }));

    const twelve = Array.from({ length: 12 }, (_, i) => hit(`https://new${i}.example/`));
    const stored = await db.transaction((tx) =>
      landSearch(tx, loman, "company", twelve, jobId, at(2), ctx),
    );
    expect(stored).toBe(10);
    const after = (await pagesOf(loman.id)).filter((p) => p.source === "search");
    expect(after.map((p) => p.url).every((u) => u.startsWith("https://new"))).toBe(true);
    expect(after).toHaveLength(10);
  });

  test("a published date is kept and a search result at a site page's URL keeps the site row", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);
    await db.insert(companyPages).values({
      companyId: loman.id,
      url: "https://loman-cdn.example/about",
      kind: "about",
      text: "Site copy",
    });

    await completeSearch(
      [
        hit("https://loman-cdn.example/about"),
        { ...hit("https://news.example/loman"), publishedAt: "2025-06-30" },
        { ...hit("https://news.example/odd"), publishedAt: "last spring" },
      ],
      at(1),
    );

    const pages = await pagesOf(loman.id);
    expect(pages.find((p) => p.url === "https://loman-cdn.example/about")).toMatchObject({
      source: "site",
      text: "Site copy",
    });
    expect(pages.find((p) => p.url === "https://news.example/loman")?.publishedAt).toEqual(
      new Date("2025-06-30T00:00:00.000Z"),
    );
    expect(pages.find((p) => p.url === "https://news.example/odd")?.publishedAt).toBeNull();
  });

  test("a result on the company's own site is not stored", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);

    await completeSearch(
      [
        hit("https://loman.example/careers"),
        hit("https://www.loman.example/"),
        hit("https://blog.LOMAN.example/post"),
        hit("https://notloman.example/"),
      ],
      at(1),
    );

    const found = (await pagesOf(loman.id)).filter((p) => p.source === "search");
    expect(found.map((p) => p.url)).toEqual(["https://notloman.example/"]);
  });

  test("a later pages completion leaves search pages in place", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);
    await completeSearch([hit("https://dir.example/loman")], at(1));

    await completePages("loman.example", [FULL], at(2));

    const pages = await pagesOf(loman.id);
    expect(pages.map((p) => [p.url, p.source])).toEqual([
      ["https://dir.example/loman", "search"],
      [ABOUT, "site"],
    ]);
  });

  test("a site page fetched at a search page's URL takes its place", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [FULL], t);
    await completeSearch([hit("https://loman-cdn.example/about")], at(1));
    const job = await claimPages("loman.example", at(2));
    const result = pagesResult([FULL]);
    result.pages.push(
      { url: "https://loman-cdn.example/about", kind: "about", text: "Site copy" },
      { url: "https://loman-cdn.example/about", kind: "team", text: "Second copy" },
    );

    expect(await completeJob(db, job, result, { now: at(2) })).toBe("ok");

    expect(
      (await pagesOf(loman.id)).map((p) => [p.url, p.source, p.kind, p.text, p.title]),
    ).toEqual([
      ["https://loman-cdn.example/about", "site", "about", "Site copy", null],
      [ABOUT, "site", "about", "Loman Brothers sells to New England.", null],
    ]);
  });

  test("two steps of one company landing at once are both in the merge", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [org({ addressCountry: "PT" })], t);
    const wiki = await claimWikidata(at(1));
    const search = await claimSearch(at(1));

    const outcomes = await Promise.all([
      completeJob(db, wiki, wikidata({ inception: "1949-02-10T00:00:00Z" }), { now: at(1) }),
      completeJob(
        db,
        search,
        { results: [hit("https://dir.example/loman")], credits: 1 },
        {
          now: at(1),
        },
      ),
    ]);

    expect(outcomes).toEqual(["ok", "ok"]);
    await drainReevaluations(db, at(1));
    expect(await keysOf(loman.id)).toEqual(["founded:1949", "headquarters:pt"]);
    const nodes = await db
      .select({ node: flowResults.node })
      .from(flowResults)
      .where(eq(flowResults.companyId, loman.id))
      .orderBy(flowResults.node);
    expect(nodes.map((n) => n.node)).toEqual(["search", "site", "wikidata"]);
    expect((await pagesOf(loman.id)).map((p) => p.url)).toContain("https://dir.example/loman");
  });
});

describe("facts flow: the pages tier", () => {
  const LOCAL = "llm:ollama:qwen3:32b";
  const PT_2019 = org({ addressCountry: "PT", foundingDate: "2019" });
  type Page = { url: string; kind: string; text: string };
  const page = (kind: string, text: string): Page => ({
    url: `https://loman.example/${kind}`,
    kind,
    text,
  });
  const ABOUT_40 =
    "Loman Brothers was founded in 1950 in the United States. Today 40 people work at Loman Brothers.";

  /** Completes an `enrich_pages` job for the domain (loman.example by default) with these organizations and pages. */
  async function completeSite(
    orgData: OrgData[],
    pages: Page[],
    now: Date,
    domain = "loman.example",
  ) {
    const job = await claimPages(domain, now);
    const result = { ...pagesResult(orgData), pages };
    expect(await completeJob(db, job, result, { now })).toBe("ok");
    await drainReevaluations(db, now);
  }

  const extractJobs = () =>
    db.select().from(jobs).where(eq(jobs.type, "llm_extract")).orderBy(jobs.createdAt);

  const output = (fields: Record<string, unknown> = {}) => ({
    team_size: null,
    headquarters: null,
    founded: null,
    leaders: [],
    ...fields,
  });

  /** Claims the queued `llm_extract` step with the default facts model. */
  async function claimExtract(now: Date) {
    const caps = [...JOBS.llm_extract.requires, LOCAL] as const;
    const [job] = await claimFor(db, workerId, [...caps], 1, 60, { now });
    if (!job) throw new Error("pages step not claimed");
    return job;
  }

  /** Claims and completes the queued `llm_extract` step with this model output. */
  async function completeExtract(answer: unknown, now: Date): Promise<string> {
    const job = await claimExtract(now);
    const result = { output: answer, provider: "ollama", model: "qwen3:32b" };
    expect(await completeJob(db, job, result, { now })).toBe("ok");
    await drainReevaluations(db, now);
    return job.id;
  }

  test("a crawl landing on a run started without pages queues the pages step", async () => {
    const loman = await createCompany("loman.example");
    await db.transaction((tx) => startFacts(tx, loman, t));

    await completeSite([PT_2019], [page("about", ABOUT_40)], at(1));

    const steps = await extractJobs();
    expect(steps.map((s) => [s.flowNode, s.status, s.companyId])).toEqual([
      ["pages", "queued", loman.id],
    ]);
  });

  test("a crawl landing on a run that has every core kind queues no pages step", async () => {
    const loman = await createCompany("loman.example");
    await db.transaction((tx) => startFacts(tx, loman, t));

    await completeSite([FULL], [page("about", ABOUT_40)], at(1));

    expect(await extractJobs()).toEqual([]);
  });

  test("a run queues the pages step for the facts model when a core kind is missing after site", async () => {
    const loman = await createCompany("loman.example");
    await completeSite(
      [PT_2019],
      [
        page("home", "Loman Brothers, New England."),
        page("privacy", "We keep your data."),
        page("about", ABOUT_40),
        page("careers", "Join the road."),
        page("team", "Willy Loman, founder."),
      ],
      t,
    );

    const [step, ...rest] = await extractJobs();
    expect(rest).toEqual([]);
    expect(step).toMatchObject({
      status: "queued",
      flowNode: "pages",
      companyId: loman.id,
      idempotencyKey: "flow:pages:loman.example",
      priority: 0,
      maxAttempts: 3,
    });
    expect(step?.requires).toContain(LOCAL);
    expect(step?.requires).toContain("job:llm_extract");
    const payload = JOBS.llm_extract.payload.parse(step?.payload);
    expect(payload.model).toEqual({
      provider: "ollama",
      model: "qwen3:32b",
      options: { temperature: 0, numCtx: 16384 },
    });
    expect(payload.prompt).toEqual(
      factsPrompt({ name: "Loman Brothers", domain: "loman.example" }),
    );
    expect(payload.schema).toEqual(FACTS_OUTPUT_SCHEMA);
    expect(payload.documents.map((d) => [d.ref, d.url])).toEqual([
      ["d1", "https://loman.example/home"],
      ["d2", "https://loman.example/about"],
      ["d3", "https://loman.example/team"],
      ["d4", "https://loman.example/careers"],
    ]);
    for (const d of payload.documents) expect(d.text.length).toBeLessThanOrEqual(3000);
  });

  test("sitemap pages are read after the named pages, up to 10 documents", async () => {
    await createCompany("loman.example");
    const sitemap = Array.from({ length: 12 }, (_, i) => ({
      url: `https://loman.example/s${String(i).padStart(2, "0")}`,
      kind: "sitemap",
      text: `Sitemap page ${i}.`,
    }));
    await completeSite([PT_2019], [...sitemap, page("about", ABOUT_40)], t);

    const [step] = await extractJobs();
    const payload = JOBS.llm_extract.payload.parse(step?.payload);
    expect(payload.documents.map((d) => d.url)).toEqual([
      "https://loman.example/about",
      ...sitemap.slice(0, 9).map((p) => p.url),
    ]);
  });

  test("a site with only sitemap pages still gets the pages step", async () => {
    await createCompany("loman.example");
    const only = { url: "https://loman.example/story", kind: "sitemap", text: ABOUT_40 };
    await completeSite([PT_2019], [only], t);
    expect((await extractJobs()).map((j) => j.flowNode)).toEqual(["pages"]);
  });

  test("a long page is cut to 3 000 characters in the payload", async () => {
    await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", `${"Loman ".repeat(8333)}12`)], t);

    const [step] = await extractJobs();
    const payload = JOBS.llm_extract.payload.parse(step?.payload);
    expect(payload.documents.map((d) => d.text.length)).toEqual([3000]);
  });

  test("no pages step when site gave all three", async () => {
    await createCompany("loman.example");
    await completeSite([FULL], [page("about", ABOUT_40)], t);
    expect(await extractJobs()).toEqual([]);
  });

  test("no pages step when the site has no page to read", async () => {
    await createCompany("loman.example");
    await completeSite([PT_2019], [page("privacy", "We keep your data.")], t);
    expect(await extractJobs()).toEqual([]);
  });

  test("pages landing fills the missing kind and a better tier's value still wins", async () => {
    const loman = await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", ABOUT_40)], t);

    const jobId = await completeExtract(
      output({
        team_size: { count: 40, ref: "d1", quote: "Today 40 people work at Loman Brothers" },
        founded: { year: 1950, ref: "d1", quote: "was founded in 1950" },
        headquarters: { country: "United States", ref: "d1", quote: "in the United States" },
      }),
      at(1),
    );

    const byKey = Object.fromEntries((await factSignals(loman.id)).map((s) => [s.key, s]));
    expect(Object.keys(byKey).sort()).toEqual(["founded:2019", "headquarters:pt", "team_size:40"]);
    expect(byKey["team_size:40"]).toMatchObject({
      jobId,
      url: "https://loman.example/about",
      evidence: "Today 40 people work at Loman Brothers",
      value: { count: 40, provider: "pages" },
    });
    expect(byKey["founded:2019"]?.value).toMatchObject({ provider: "site" });
  });

  test("a new run asks the model tier again and its value replaces the previous run's", async () => {
    const loman = await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", ABOUT_40)], t);
    await completeExtract(
      output({ team_size: { count: 40, ref: "d1", quote: "Today 40 people work" } }),
      at(1),
    );
    expect(await keysOf(loman.id)).toContain("team_size:40");

    await completeSite(
      [PT_2019],
      [page("about", "Today 55 people work at Loman Brothers.")],
      at(91),
    );
    expect((await extractJobs()).map((j) => j.status)).toEqual(["done", "queued"]);
    await completeExtract(
      output({ team_size: { count: 55, ref: "d1", quote: "Today 55 people work" } }),
      at(92),
    );

    const keys = await keysOf(loman.id);
    expect(keys).toContain("team_size:55");
    expect(keys).not.toContain("team_size:40");
  });

  test("the same team size re-landed with another quote is a provenance change", async () => {
    const loman = await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", ABOUT_40)], t);
    await completeExtract(
      output({ team_size: { count: 40, ref: "d1", quote: "Today 40 people work" } }),
      at(1),
    );
    const before = (await factSignals(loman.id)).find((s) => s.key === "team_size:40");

    await completeSite(
      [PT_2019],
      [page("about", "A crew of 40 people at Loman Brothers.")],
      at(91),
    );
    const jobId = await completeExtract(
      output({ team_size: { count: 40, ref: "d1", quote: "A crew of 40 people" } }),
      at(92),
    );

    const after = (await factSignals(loman.id)).find((s) => s.key === "team_size:40");
    expect(after?.id).toBe(before?.id as string);
    expect(after).toMatchObject({ jobId, evidence: "A crew of 40 people" });
  });

  test("the facts model's industry phrases need a quote and are not fact signals", async () => {
    const loman = await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", `${ABOUT_40} We do freight forwarding.`)], t);

    await completeExtract(
      output({
        team_size: { count: 40, ref: "d1", quote: "Today 40 people work at Loman Brothers" },
        industries: [
          { phrase: "Freight forwarding", ref: "d1", quote: "We do freight forwarding" },
          { phrase: "Aerospace", ref: "d1", quote: "We build rockets for the moon" },
        ],
      }),
      at(1),
    );

    const [row] = await db
      .select()
      .from(flowResults)
      .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "pages")));
    const data = row?.data as { findings: { kind: string; value: unknown }[] } | undefined;
    const findings = data?.findings ?? [];
    expect(findings.filter((f) => f.kind === "industry").map((f) => f.value)).toEqual([
      { phrase: "Freight forwarding" },
    ]);
    expect(await keysOf(loman.id)).toEqual(["founded:2019", "headquarters:pt", "team_size:40"]);
    expect(await missingKinds(db, loman.id)).toEqual([]);
  });

  test("an output that is not the schema lands with no findings", async () => {
    const loman = await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", ABOUT_40)], t);

    const jobId = await completeExtract({ answer: "Loman Brothers has 40 staff" }, at(1));

    const [row] = await db
      .select()
      .from(flowResults)
      .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "pages")));
    expect(row).toMatchObject({ jobId, data: { findings: [] } });
    expect(await keysOf(loman.id)).toEqual(["founded:2019", "headquarters:pt"]);
    const [step] = await extractJobs();
    expect(step?.status).toBe("done");
  });

  test("the quote check runs before the completing transaction", async () => {
    const { app, db: appDb } = await testApp();
    db = appDb;
    workerId = (await createWorkerToken(db, "w1")).id;
    const { token } = await createWorkerToken(db, "gpu");
    await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", ABOUT_40)], t);
    const api = workerApi(app, token, { capabilities: [...JOBS.llm_extract.requires, LOCAL] });
    const [job] = (await (await api.claim()).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("pages step not claimed");

    const accept = spyOn(shared, "acceptExtract");
    const gate = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT id FROM jobs WHERE id = ${job.id} FOR UPDATE`),
    );
    const answer = output({ team_size: { count: 40, ref: "d1", quote: "Today 40 people work" } });
    const completing = api.complete(job.id, job.leaseToken, {
      output: answer,
      provider: "ollama",
      model: "qwen3:32b",
    });
    try {
      await lockWaits(db, 1, completing);
      expect(accept).toHaveBeenCalledTimes(1);
    } finally {
      gate.release();
      await gate.done;
      accept.mockRestore();
    }
    expect((await completing).status).toBe(204);
  });

  /** A test app sharing `db`, and a worker's API that wants the pages step. */
  async function extractApi() {
    const { app, db: appDb } = await testApp();
    db = appDb;
    workerId = (await createWorkerToken(db, "w1")).id;
    const { token } = await createWorkerToken(db, "gpu");
    return workerApi(app, token, { capabilities: [...JOBS.llm_extract.requires, LOCAL] });
  }

  test("a model step claimed after its kinds were filled is done without being handed out", async () => {
    const api = await extractApi();
    const loman = await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", ABOUT_40)], t);
    await completeWikidata(wikidata({ employees: 40 }), at(1));

    const res = await api.claim();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    const [step, ...rest] = await extractJobs();
    expect(rest).toEqual([]);
    expect(step).toMatchObject({ status: "done", result: null, attempts: 1, leaseToken: null });
    const pages = await db
      .select()
      .from(flowResults)
      .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "pages")));
    expect(pages).toEqual([]);
  });

  test("a model step is handed out while a kind is missing", async () => {
    const api = await extractApi();
    await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", ABOUT_40)], t);
    await completeWikidata(wikidata({ hqCountry: "US" }), at(1));

    const handed = (await (await api.claim()).json()) as { id: string }[];
    const [step] = await extractJobs();
    expect(handed.map((j) => j.id)).toEqual([step?.id as string]);
    expect(step?.status).toBe("leased");
  });

  test("a step behind a skipped one is handed out in the same claim", async () => {
    const api = await extractApi();
    await createCompany("loman.example");
    await completeSite([PT_2019], [page("about", ABOUT_40)], t);
    await completeWikidata(wikidata({ employees: 40 }), at(1));
    const biff = await createCompany("biff.example", "Biff Sporting Goods");
    const about = { url: "https://biff.example/about", kind: "about", text: ABOUT_40 };
    await completeSite([PT_2019], [about], at(1), "biff.example");

    const res = await api.claim(1, 0);
    const handed = (await res.json()) as { id: string }[];
    const steps = await extractJobs();
    expect(steps.map((s) => [s.companyId, s.status])).toEqual([
      [expect.any(String), "done"],
      [biff.id, "leased"],
    ]);
    expect(handed.map((j) => j.id)).toEqual([steps[1]?.id as string]);
  });
});

describe("facts flow: the search readers", () => {
  const LOCAL = "llm:ollama:qwen3:32b";
  const REMOTE = { provider: "gemini" as const, model: "gemini-test-flash" };
  const PT_2019 = org({ addressCountry: "PT", foundingDate: "2019" });
  const about = { url: ABOUT, kind: "about", text: "Loman Brothers sells to New England." };
  const forty = {
    ...hit("https://directory.example/loman", 0.9),
    text: "Today 40 people work at Loman Brothers.",
  };
  const fortyFive = {
    ...hit("https://news.example/loman", 0.5),
    text: "About 45 people work at Loman Brothers.",
  };

  const readerJobs = async () =>
    (
      await db.select().from(jobs).where(eq(jobs.type, "llm_extract")).orderBy(jobs.createdAt)
    ).filter((j) => j.flowNode?.startsWith("search-"));

  /** A run whose site gave headquarters and founding year, with the search step still to land. */
  async function startRun() {
    const loman = await createCompany("loman.example");
    const job = await claimPages("loman.example", t);
    const result = { ...pagesResult([PT_2019]), pages: [about] };
    expect(await completeJob(db, job, result, { now: t })).toBe("ok");
    await drainReevaluations(db, t);
    return loman;
  }

  /** Claims every queued llm_extract the capabilities fit, completes the one of this node. */
  async function completeReader(node: string, capabilities: string[], answer: unknown, now: Date) {
    const caps = [...JOBS.llm_extract.requires, ...capabilities];
    const claimed = await claimFor(db, workerId, caps, 10, 60, { now });
    const wanted = (await readerJobs()).find((j) => j.flowNode === node);
    const job = claimed.find((j) => j.id === wanted?.id);
    if (!job) throw new Error(`${node} not claimed`);
    const provider = node === "search-remote" ? REMOTE : { provider: "ollama", model: "qwen3:32b" };
    expect(await completeJob(db, job, { output: answer, ...provider }, { now })).toBe("ok");
    await drainReevaluations(db, now);
    return job.id;
  }

  const answerOf = (count: number, ref: string, quote: string) => ({
    team_size: { count, ref, quote },
    headquarters: null,
    founded: null,
    leaders: [],
  });

  test("search landing queues the local reader over the search pages when a core kind is missing", async () => {
    const loman = await startRun();
    await completeSearch([forty, fortyFive], at(1));

    const [step, ...rest] = await readerJobs();
    expect(rest).toEqual([]);
    expect(step).toMatchObject({
      status: "queued",
      flowNode: "search-local",
      companyId: loman.id,
      idempotencyKey: "flow:search-local:loman.example",
      priority: 0,
    });
    expect(step?.requires).toContain(LOCAL);
    expect(step?.requires).toContain("job:llm_extract");
    const payload = JOBS.llm_extract.payload.parse(step?.payload);
    expect(payload.model).toEqual({
      provider: "ollama",
      model: "qwen3:32b",
      options: { temperature: 0, numCtx: 16384 },
    });
    expect(payload.prompt).toEqual(
      factsPrompt({ name: "Loman Brothers", domain: "loman.example" }),
    );
    expect(payload.schema).toEqual(FACTS_OUTPUT_SCHEMA);
    expect(payload.documents.map((d) => [d.ref, d.url])).toEqual([
      ["d1", forty.url],
      ["d2", fortyFive.url],
    ]);
    expect(payload.documents[0]?.text).toContain(forty.snippet);
    expect(payload.documents[0]?.text).toContain("Today 40 people work");
  });

  /** A live session of another worker offering the Gemini capability. */
  async function geminiWorkerOnline(model = "gemini-test-flash") {
    const other = (await createWorkerToken(db, "gemini-worker")).id;
    await sessionFor(db, other, [`llm:gemini:${model}`], { now: at(1) });
  }

  test("the readers carry the priority of the search step that queued them", async () => {
    await putLlmSettings(db, { factsRemote: REMOTE });
    await geminiWorkerOnline();
    await startRun();
    await db.update(jobs).set({ priority: -1 }).where(eq(jobs.type, "web_search"));
    await completeSearch([forty], at(1));
    const steps = await readerJobs();
    expect(steps.map((s) => s.flowNode).sort()).toEqual(["search-local", "search-remote"]);
    expect(steps.map((s) => s.priority)).toEqual([-1, -1]);
  });

  test("with a remote facts model set and a worker offering Gemini it also queues the remote reader requiring llm:gemini:gemini-test-flash", async () => {
    await putLlmSettings(db, { factsRemote: REMOTE });
    await geminiWorkerOnline();
    await startRun();
    await completeSearch([forty, fortyFive], at(1));

    const steps = await readerJobs();
    expect(steps.map((s) => s.flowNode).sort()).toEqual(["search-local", "search-remote"]);
    const gemini = steps.find((s) => s.flowNode === "search-remote");
    expect(gemini?.requires).toContain("llm:gemini:gemini-test-flash");
    expect(gemini?.requires).not.toContain("llm:gemini");
    expect(gemini?.requires.some((r) => r.startsWith("llm:ollama"))).toBe(false);
    const payload = JOBS.llm_extract.payload.parse(gemini?.payload);
    expect(payload.model).toEqual({
      provider: "gemini",
      model: "gemini-test-flash",
      options: { temperature: 0, numCtx: 16384 },
    });
    expect(payload.documents.map((d) => d.url)).toEqual([forty.url, fortyFive.url]);
  });

  test("the default remote model queues the remote reader once a worker offers Gemini", async () => {
    await geminiWorkerOnline("gemini-3.5-flash-lite");
    await startRun();
    await completeSearch([forty], at(1));
    const gemini = (await readerJobs()).find((s) => s.flowNode === "search-remote");
    expect(JOBS.llm_extract.payload.parse(gemini?.payload).model).toMatchObject({
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
    });
  });

  test("without a worker offering Gemini only the local reader is queued", async () => {
    await putLlmSettings(db, { factsRemote: REMOTE });
    await sessionFor(db, workerId, [LOCAL], { now: at(1) });
    await startRun();
    await completeSearch([forty], at(1));
    expect((await readerJobs()).map((s) => s.flowNode)).toEqual(["search-local"]);
  });

  const FLASH = { provider: "openai" as const, model: "deepseek-flash" };
  const FLASH_CAP = "llm:openai:deepseek-flash";
  const PRO_CAP = "llm:openai:deepseek-v4-pro";

  /** A live session of another worker offering these capabilities. */
  async function remoteWorkerOnline(capabilities: string[]) {
    const other = (await createWorkerToken(db, "remote-worker")).id;
    await sessionFor(db, other, capabilities, { now: at(1) });
  }

  test("with an OpenAI-compatible remote model and a worker offering it the remote reader is queued requiring that model", async () => {
    await putLlmSettings(db, { factsRemote: FLASH });
    await remoteWorkerOnline([FLASH_CAP]);
    await startRun();
    await completeSearch([forty], at(1));

    const steps = await readerJobs();
    expect(steps.map((s) => s.flowNode).sort()).toEqual(["search-local", "search-remote"]);
    const remote = steps.find((s) => s.flowNode === "search-remote");
    expect(remote?.requires).toContain(FLASH_CAP);
    expect(remote?.requires).not.toContain("llm:gemini");
    expect(JOBS.llm_extract.payload.parse(remote?.payload).model).toEqual({
      ...FLASH,
      options: { temperature: 0, numCtx: 16384 },
    });
  });

  test("a worker offering only another OpenAI-compatible model does not get the remote reader queued", async () => {
    await putLlmSettings(db, { factsRemote: FLASH });
    await remoteWorkerOnline([PRO_CAP]);
    await startRun();
    await completeSearch([forty], at(1));
    expect((await readerJobs()).map((s) => s.flowNode)).toEqual(["search-local"]);
  });

  test("saving another remote model points queued search-remote steps at it", async () => {
    await putLlmSettings(db, { factsRemote: FLASH });
    await remoteWorkerOnline([FLASH_CAP, PRO_CAP]);
    await startRun();
    await completeSearch([forty], at(1));
    const queued = (await readerJobs()).find((s) => s.flowNode === "search-remote");
    const [leased] = await db
      .insert(jobs)
      .values({
        ...(queued as NonNullable<typeof queued>),
        id: undefined,
        status: "leased",
        idempotencyKey: "leased-remote",
      })
      .returning();

    await putLlmSettings(
      db,
      { factsRemote: { provider: "openai", model: "deepseek-v4-pro" } },
      at(1),
    );

    const after = await readerJobs();
    const moved = after.find((s) => s.id === queued?.id);
    expect(moved?.status).toBe("queued");
    expect(moved?.requires).toContain(PRO_CAP);
    expect(moved?.requires).not.toContain(FLASH_CAP);
    expect(moved?.requires).toContain("job:llm_extract");
    expect(JOBS.llm_extract.payload.parse(moved?.payload).model).toEqual({
      provider: "openai",
      model: "deepseek-v4-pro",
      options: { temperature: 0, numCtx: 16384 },
    });
    expect(after.find((s) => s.id === leased?.id)).toEqual(leased as NonNullable<typeof leased>);
  });

  describe("a change of the local facts model", () => {
    const queuedLocal = async () => {
      await startRun();
      await completeSearch([forty], at(1));
      const [step] = await readerJobs();
      expect(step).toMatchObject({ flowNode: "search-local", status: "queued" });
      return step;
    };

    const GEMMA = "llm:ollama:gemma3:27b";

    test("a facts model change retargets the queued step to the new model", async () => {
      const step = await queuedLocal();
      await putLlmSettings(db, { facts: { provider: "ollama", model: "gemma3:27b" } });
      const [moved] = await readerJobs();
      expect(moved).toMatchObject({ id: step?.id, status: "queued" });
      expect(moved?.requires).toContain(GEMMA);
      expect(moved?.requires).not.toContain(LOCAL);
      expect(moved?.requires).toContain("job:llm_extract");
      expect(JOBS.llm_extract.payload.parse(moved?.payload).model).toMatchObject({
        provider: "ollama",
        model: "gemma3:27b",
      });
    });

    test("a step queued under an old default is retargeted when a worker session starts", async () => {
      const step = await queuedLocal();
      await db
        .insert(settings)
        .values({
          key: "llmTasks",
          value: { qualify: { provider: "ollama", model: "gemma3:27b", fragment: "" } },
        })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: { qualify: { provider: "ollama", model: "gemma3:27b", fragment: "" } } },
        });
      expect((await readerJobs())[0]?.requires).toContain(LOCAL);
      await sessionFor(db, workerId, [GEMMA], { now: at(1) });
      const moved = (await readerJobs()).find((j) => j.id === step?.id);
      expect(moved?.requires).toContain(GEMMA);
      expect(moved?.requires).not.toContain(LOCAL);
    });

    test("a rename to the same capability leaves the steps untouched", async () => {
      const step = await queuedLocal();
      await putLlmSettings(db, { facts: { provider: "ollama", model: "QWEN3:32B" } });
      expect(await readerJobs()).toEqual([step as NonNullable<typeof step>]);
    });

    test("follows the qualify model while the facts model is unset", async () => {
      await queuedLocal();
      await putLlmSettings(db, {
        qualify: { provider: "ollama", model: "gemma3:27b", fragment: "" },
      });
      expect((await readerJobs())[0]?.requires).toContain(GEMMA);
    });

    test("leaves the steps when the effective facts model is unchanged", async () => {
      await putLlmSettings(db, { facts: { provider: "ollama", model: "qwen3:32b" } });
      await queuedLocal();
      await putLlmSettings(db, {
        qualify: { provider: "ollama", model: "gemma3:27b", fragment: "" },
      });
      expect((await readerJobs())[0]?.requires).toContain(LOCAL);
    });
  });

  test("a Gemini session that ended within a day still counts, one that ended earlier does not", async () => {
    for (const [hours, nodes] of [
      [1, ["search-local", "search-remote"]],
      [25, ["search-local"]],
    ] as const) {
      await resetDb(db);
      workerId = (await createWorkerToken(db, "w1")).id;
      await geminiWorkerOnline("gemini-3.5-flash-lite");
      await db
        .update(workerSessions)
        .set({ endedAt: new Date(at(1).getTime() - hours * 3_600_000), endReason: "closed" });
      await startRun();
      await completeSearch([forty], at(1));
      expect((await readerJobs()).map((s) => s.flowNode).sort()).toEqual([...nodes]);
    }
  });

  test("an explicit null keeps the remote reader off even with a Gemini worker", async () => {
    await geminiWorkerOnline();
    await putLlmSettings(db, { factsRemote: null });
    await startRun();
    await completeSearch([forty], at(1));
    expect((await readerJobs()).map((s) => s.flowNode)).toEqual(["search-local"]);
  });

  test("clearing the remote facts model stops the remote reader from being queued", async () => {
    await geminiWorkerOnline();
    await putLlmSettings(db, { factsRemote: REMOTE });
    await putLlmSettings(db, { factsRemote: null });
    await startRun();
    await completeSearch([forty], at(1));
    expect((await readerJobs()).map((s) => s.flowNode)).toEqual(["search-local"]);
  });

  test("no reader is queued when the search found nothing", async () => {
    await putLlmSettings(db, { factsRemote: REMOTE });
    await startRun();
    await completeSearch([], at(1));
    expect(await readerJobs()).toEqual([]);
  });

  test("no reader is queued when the other tiers already found every core kind", async () => {
    await putLlmSettings(db, { factsRemote: REMOTE });
    await startRun();
    await completeWikidata(wikidata({ employees: 38 }), at(1));
    await completeSearch([forty], at(1));
    expect(await readerJobs()).toEqual([]);
  });

  test("the remote reader's value wins over the local reader's and over wikidata's, whatever order they land in", async () => {
    for (const order of [
      ["local", "wikidata", "gemini"],
      ["gemini", "wikidata", "local"],
    ]) {
      await resetDb(db);
      workerId = (await createWorkerToken(db, "w1")).id;
      await putLlmSettings(db, { factsRemote: REMOTE });
      await geminiWorkerOnline();
      const loman = await startRun();
      await completeSearch([forty, fortyFive], at(1));
      const land = {
        local: () =>
          completeReader(
            "search-local",
            [LOCAL],
            answerOf(40, "d1", "Today 40 people work"),
            at(2),
          ),
        gemini: () =>
          completeReader(
            "search-remote",
            ["llm:gemini:gemini-test-flash"],
            answerOf(45, "d2", "About 45 people work"),
            at(2),
          ),
        wikidata: () => completeWikidata(wikidata({ employees: 38 }), at(2)),
      };
      for (const who of order) await land[who as keyof typeof land]();
      const keys = (await keysOf(loman.id)).filter((k) => k?.startsWith("team_size"));
      expect(keys).toEqual(["team_size:45"]);
    }
  });

  test("a remote step nobody serves leaves the other tiers' facts in place", async () => {
    await putLlmSettings(db, { factsRemote: REMOTE });
    await geminiWorkerOnline();
    const loman = await startRun();
    await completeSearch([forty], at(1));
    await completeReader(
      "search-local",
      [LOCAL],
      answerOf(40, "d1", "Today 40 people work"),
      at(2),
    );

    expect(await keysOf(loman.id)).toContain("team_size:40");
    const gemini = (await readerJobs()).find((s) => s.flowNode === "search-remote");
    expect(gemini?.status).toBe("queued");
  });
});

describe("facts flow: landings and the pass", () => {
  const markOf = async (companyId: string) =>
    (await db.select().from(reevaluations).where(eq(reevaluations.companyId, companyId)))[0];

  test("a wikidata landing stores its result and marks the company; the facts signals appear after the pass", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [], t);
    const step = await claimWikidata(at(1));

    const result = wikidata({ inception: "1949-02-10T00:00:00Z" });
    expect(await completeJob(db, step, result, { now: at(1) })).toBe("ok");

    const nodes = await db
      .select({ node: flowResults.node })
      .from(flowResults)
      .where(eq(flowResults.companyId, loman.id));
    expect(nodes.map((n) => n.node).sort()).toEqual(["site", "wikidata"]);
    expect(await markOf(loman.id)).toMatchObject({ requested: 2, done: 1, mergeAt: 2 });
    expect(await keysOf(loman.id)).toEqual([]);

    await drainReevaluations(db, at(2));
    expect(await keysOf(loman.id)).toEqual(["founded:1949"]);
  });

  test("a changed facts merge bumps merge_seq and moves last_enriched_at; a same-value one does neither", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [org({ numberOfEmployees: { value: 12 } })], t);
    const first = await companyRow(loman.id);
    expect(first.lastEnrichedAt).toEqual(t);

    await completeWikidata(wikidata(), at(1));
    const same = await companyRow(loman.id);
    expect([same.mergeSeq, same.lastEnrichedAt]).toEqual([first.mergeSeq, t]);

    await db.transaction(async (tx) => {
      const finding = {
        kind: "team_size",
        value: { count: 40 },
        sources: [{ url: "https://www.wikidata.org/wiki/Q4242" }],
        jobId: null,
      };
      await putResult(tx, loman.id, "wikidata", { findings: [finding] }, null, at(2));
      await requestReevaluation(tx, loman.id, at(2), { merge: true });
    });
    await drainReevaluations(db, at(2));
    const changed = await companyRow(loman.id);
    expect([changed.mergeSeq, changed.lastEnrichedAt]).toEqual([first.mergeSeq + 1, at(2)]);
  });

  test("a step completion commits while another transaction holds the company", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [], t);
    const wiki = await claimWikidata(at(1));
    const search = await claimSearch(at(1));
    const [feeds] = await claimFor(db, workerId, [...JOBS.feed_fetch.requires], 1, 60, {
      now: at(1),
    });
    if (!feeds) throw new Error("feeds step not claimed");
    const outcomes: unknown[] = [];
    const land = (job: typeof wiki, result: unknown) => async () => {
      outcomes.push(await completeJob(db, job, result, { now: at(1) }));
    };

    await whileCompanyHeld(db, loman.id, land(wiki, wikidata({ hqCountry: "US" })));
    await whileCompanyHeld(
      db,
      loman.id,
      land(search, { results: [hit("https://dir.example/loman")], credits: 1 }),
    );
    await whileCompanyHeld(db, loman.id, land(feeds, { items: [] }));

    expect(outcomes).toEqual(["ok", "ok", "ok"]);
  });

  test("the first search landing settles a rule that checks search", async () => {
    const noTeamSize: Rule = {
      id: "no-team-size",
      label: "No team size known",
      kind: "signal",
      filter: 's.type == "team_size"',
      test: { op: "missing", steps: ["search"] },
      effect: { points: 10 },
    };
    const svc = await createService("quiet", [noTeamSize]);
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [], t);
    const search = await claimSearch(at(1));

    await whileCompanyHeld(db, loman.id, () =>
      completeJob(
        db,
        search,
        { results: [hit("https://dir.example/loman")], credits: 1 },
        {
          now: at(1),
        },
      ),
    );
    await drainReevaluations(db, at(2));

    const [result] = await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman.id));
    expect(result).toMatchObject({ serviceId: svc, score: 10 });
  });

  test("a pass after a dns landing, a fit or a flag leaves facts and posts signals, merge_seq and the facts stamp as they were", async () => {
    const loman = await createCompany("loman.example");
    await db.insert(signals).values({
      companyId: loman.id,
      step: "posts",
      type: "post",
      url: "https://loman.example/blog/1",
      key: "post:https://loman.example/blog/1",
      strength: "weak",
      observedAt: t,
      value: { platform: "blog", title: "A post", role: "company" },
    });
    const snapshot = async () => ({
      signals: (await db.select().from(signals).where(eq(signals.companyId, loman.id))).map((r) => [
        r.id,
        r.key,
      ]),
      mergeSeq: (await companyRow(loman.id)).mergeSeq,
      stamps: await db.select().from(enrichSteps).where(eq(enrichSteps.companyId, loman.id)),
    });
    const before = await snapshot();

    await db.transaction((tx) => requestReevaluation(tx, loman.id, at(1), { evidence: true }));
    expect(await drainReevaluations(db, at(2))).toBe(1);

    expect(await snapshot()).toEqual(before);
  });

  test("a search landing waits on the page rows post retention holds, not on the company", async () => {
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [], t);
    const old = "https://dir.example/old";
    await db.insert(companyPages).values({
      companyId: loman.id,
      url: old,
      kind: "search",
      source: "search",
      purpose: "company",
      text: "",
      fetchedAt: at(-400),
    });
    const search = await claimSearch(at(1));
    const company = await heldTransaction(db, (tx) => lockCompany(tx, loman.id));
    const retention = await heldTransaction(db, async (tx) => {
      await tx.execute(sql`SELECT url FROM company_pages
        WHERE company_id = ${loman.id} AND url = ${old} ORDER BY url FOR UPDATE`);
      await tx.execute(
        sql`DELETE FROM company_pages WHERE company_id = ${loman.id} AND url = ${old}`,
      );
    });

    try {
      let settled = false;
      const landing = completeJob(
        db,
        search,
        { results: [hit("https://dir.example/new")], credits: 1 },
        { now: at(1) },
      ).finally(() => {
        settled = true;
      });
      await lockWaits(db, 1, landing);
      expect(settled).toBe(false);
      retention.release();
      await retention.done;

      const late = Bun.sleep(2_000).then(() => "late");
      expect(await Promise.race([landing, late])).toBe("ok");
    } finally {
      retention.release();
      company.release();
      await company.done;
    }
    expect((await pagesOf(loman.id)).map((p) => p.url)).toContain("https://dir.example/new");
    expect((await pagesOf(loman.id)).map((p) => p.url)).not.toContain(old);
  });
});

describe("facts flow: a failing follow-up", () => {
  afterEach(async () => {
    await db.execute(sql`DROP TRIGGER IF EXISTS willy_test_fault ON flow_runs`);
    await db.execute(sql`DROP TRIGGER IF EXISTS willy_test_fault ON signals`);
    await db.execute(sql`DROP TRIGGER IF EXISTS willy_test_fault ON jobs`);
    await db.execute(sql`DROP FUNCTION IF EXISTS willy_test_fault()`);
  });

  test("a follow-up that throws leaves the pages job done with its result, pages and signals stored, and records one Issue naming the company and the step", async () => {
    await db.execute(sql`CREATE OR REPLACE FUNCTION willy_test_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault starting a run'; END $$`);
    await db.execute(sql`CREATE TRIGGER willy_test_fault BEFORE INSERT ON flow_runs
      FOR EACH ROW EXECUTE FUNCTION willy_test_fault()`);
    const recorder = issueRecorder(db, silentLogger, () => t);
    const fault = await createCompany("fault.example");

    const jobId = await completePages("fault.example", [FULL], t, recorder);

    const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.status).toBe("done");
    expect(job?.result).toMatchObject({ orgData: [FULL] });
    const pages = await db.select().from(companyPages).where(eq(companyPages.companyId, fault.id));
    expect(pages.map((p) => p.url)).toEqual([ABOUT]);
    const stored = await db
      .select()
      .from(signals)
      .where(and(eq(signals.companyId, fault.id), eq(signals.step, "pages")));
    expect(stored.map((s) => s.type)).toEqual(["page"]);
    expect(await runStart(fault.id)).toBeNull();
    const [site] = await db
      .select()
      .from(flowResults)
      .where(and(eq(flowResults.companyId, fault.id), eq(flowResults.node, "site")));
    expect(site?.landedAt).toEqual(t);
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

  test("a posts queueing that throws leaves the run started and its facts steps queued, with one Issue for posts", async () => {
    await db.execute(sql`CREATE OR REPLACE FUNCTION willy_test_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault queueing feeds'; END $$`);
    await db.execute(sql`CREATE TRIGGER willy_test_fault BEFORE INSERT ON jobs
      FOR EACH ROW WHEN (NEW.type = 'feed_fetch') EXECUTE FUNCTION willy_test_fault()`);
    const recorder = issueRecorder(db, silentLogger, () => t);
    const loman = await createCompany("loman.example");

    await completePages("loman.example", [FULL], t, recorder);

    expect(await runStart(loman.id)).toEqual(t);
    expect((await stepJobs()).map((j) => j.status)).toEqual(["queued"]);
    expect(await db.select().from(issues)).toMatchObject([
      { kind: "follow_up_failed", detail: { domain: "loman.example", step: "posts" } },
    ]);
  });

  test("a facts merge that throws leaves the wikidata step done with its flow_results row and one merge Issue, and the next landing merges both", async () => {
    const recorder = issueRecorder(db, silentLogger, () => t);
    const loman = await createCompany("loman.example");
    await completePages("loman.example", [org({ numberOfEmployees: { value: 12 } })], t);
    await db.execute(sql`CREATE OR REPLACE FUNCTION willy_test_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault merging facts'; END $$`);
    await db.execute(sql`CREATE TRIGGER willy_test_fault BEFORE INSERT ON signals
      FOR EACH ROW WHEN (NEW.step = 'facts') EXECUTE FUNCTION willy_test_fault()`);

    const jobId = await completeWikidata(
      wikidata({ inception: "1949-02-10T00:00:00Z" }),
      at(1),
      recorder,
    );

    expect((await stepJobs()).map((j) => [j.id, j.status])).toEqual([[jobId, "done"]]);
    const [row] = await db
      .select()
      .from(flowResults)
      .where(and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "wikidata")));
    expect(row).toEqual(expect.objectContaining({ jobId, landedAt: at(1) }));
    expect(await keysOf(loman.id)).toEqual(["team_size:12"]);
    expect(await db.select().from(issues)).toMatchObject([
      {
        kind: "merge_failed",
        detail: { domain: "loman.example", merge: "facts" },
        count: 1,
      },
    ]);

    await db.execute(sql`DROP TRIGGER willy_test_fault ON signals`);
    await completePages("loman.example", [org({ numberOfEmployees: { value: 12 } })], at(2));
    expect(await keysOf(loman.id)).toEqual(["founded:1949", "team_size:12"]);
  });
});
