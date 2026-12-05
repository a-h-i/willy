import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type OrgData, type Rule, type Signal } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  cloudRanges,
  companies,
  companyAddresses,
  companyPages,
  enrichSteps,
  flowResults,
  flowRuns,
  issues,
  jobs,
  leads,
  reevaluations,
  ruleResults,
  services,
  signalFirstSeen,
  signals,
} from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { startEnrich } from "../src/flows/enrich";
import { issueRecorder, type noIssues } from "../src/issues/record";
import { ensureLead } from "../src/leads/lifecycle";
import { sweepSettledFits } from "../src/qualify/sweep";
import { sweepRules } from "../src/rules/sweep";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  heldTransaction,
  lockWaits,
  resetDb,
  testDb,
  webSearchOffered,
  whileCompanyHeld,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00.000Z");
const MINUTE = 60_000;
const at = (minutes: number) => new Date(t.getTime() + minutes * MINUTE);
const OBSERVED = "2026-12-01T09:00:00.000Z";
const DOMAIN = "loman.example";
const NAME = "Loman Brothers";

const ENRICH_TYPES = [
  "enrich_dns",
  "enrich_http",
  "enrich_pages",
  "enrich_subdomains",
  "enrich_jobs",
  "enrich_github",
  "enrich_status",
] as const;
type EnrichType = (typeof ENRICH_TYPES)[number];

function sig(step: Signal["step"], name: string, observedAt = OBSERVED): Signal {
  return {
    step,
    type: "tech",
    value: { name },
    url: `https://${DOMAIN}`,
    strength: "medium",
    observedAt,
  };
}

const MX_GOOGLE_SIGNAL: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: `https://${DOMAIN}`,
  strength: "medium",
  observedAt: OBSERVED,
};

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const FULL: OrgData = {
  url: `https://${DOMAIN}/about`,
  numberOfEmployees: { value: 12 },
  foundingDate: "2019-03-01",
  addressCountry: "PT",
  founders: ["Willy Loman"],
};

const PAYLOADS: Record<EnrichType, (domain: string) => unknown> = {
  enrich_dns: (domain) => ({ domain }),
  enrich_http: (domain) => ({ domain }),
  enrich_pages: (domain) => ({ domain, baseUrl: `https://${domain}/` }),
  enrich_subdomains: (domain) => ({ domain }),
  enrich_jobs: (domain) => ({ domain, name: NAME, careersLinks: [] }),
  enrich_github: (domain) => ({ domain, name: NAME, githubLinks: [] }),
  enrich_status: (domain) => ({ domain, name: NAME, statusLinks: [] }),
};

const STEPS: Record<EnrichType, Signal["step"]> = {
  enrich_dns: "dns",
  enrich_http: "http",
  enrich_pages: "pages",
  enrich_subdomains: "subdomains",
  enrich_jobs: "jobs",
  enrich_github: "github",
  enrich_status: "status",
};

/** A result of the type carrying these signals and nothing else. */
function resultOf(type: EnrichType, list: Signal[]): unknown {
  if (type === "enrich_http") return { signals: list, finalUrl: null };
  if (type === "enrich_pages")
    return { signals: list, pages: [], links: { careers: [], github: [] } };
  return { signals: list };
}

async function createCompany(domain = DOMAIN, name = NAME) {
  const [row] = await db.insert(companies).values({ domain, name }).returning();
  if (!row) throw new Error("company not created");
  return row;
}

type Company = Awaited<ReturnType<typeof createCompany>>;

/** Queues the company's step of `type` as its flow node and claims it. */
async function claimStep(company: Company, type: EnrichType, now: Date, payload?: unknown) {
  await db.transaction((tx) =>
    enqueueStep(tx, company, type, type, payload ?? PAYLOADS[type](company.domain), now),
  );
  const [row] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(eq(jobs.idempotencyKey, `flow:${type}:${company.domain}`), eq(jobs.status, "queued")),
    );
  if (!row) throw new Error(`${type} not queued`);
  const claimed = await claimFor(db, workerId, [...JOBS[type].requires], 20, 60, { now });
  const job = claimed.find((j) => j.id === row.id);
  if (!job) throw new Error(`${type} not claimed`);
  return job;
}

/** Queues, claims and completes the company's step of `type` with `result`; returns the job id. */
async function land(
  company: Company,
  type: EnrichType,
  result: unknown,
  now: Date,
  opts: { payload?: unknown; issues?: typeof noIssues } = {},
) {
  const job = await claimStep(company, type, now, opts.payload);
  expect(await completeJob(db, job, result, { now, issues: opts.issues })).toBe("ok");
  return job.id;
}

const activeJobs = () =>
  db
    .select({
      type: jobs.type,
      key: jobs.idempotencyKey,
      node: jobs.flowNode,
      companyId: jobs.companyId,
      payload: jobs.payload,
    })
    .from(jobs)
    .where(eq(jobs.status, "queued"))
    .orderBy(asc(jobs.idempotencyKey));

const queuedKeys = async () => (await activeJobs()).map((j) => j.key);

const signalsOf = (companyId: string) =>
  db
    .select({ step: signals.step, key: signals.key, jobId: signals.jobId })
    .from(signals)
    .where(eq(signals.companyId, companyId))
    .orderBy(asc(signals.step), asc(signals.key));

async function companyRow(id: string) {
  const [row] = await db.select().from(companies).where(eq(companies.id, id));
  if (!row) throw new Error("company gone");
  return row;
}

async function siteRow(companyId: string) {
  const [row] = await db
    .select()
    .from(flowResults)
    .where(and(eq(flowResults.companyId, companyId), eq(flowResults.node, "site")));
  return row;
}

async function markOf(companyId: string) {
  const [row] = await db.select().from(reevaluations).where(eq(reevaluations.companyId, companyId));
  return row;
}

/** A crawl result whose home page names the site `orgName`. */
const namedCrawl = (orgName: string) => ({
  signals: [],
  pages: [],
  links: { careers: ["https://acme-tools.io/careers"], github: [] },
  siteMeta: { orgName, keywords: [] },
});

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
  await webSearchOffered(db, t);
});

describe("enrich flow: the chain", () => {
  test("startEnrich queues enrich_dns and enrich_http tagged with their node and company under flow keys and stamps enrich_requested_at", async () => {
    const loman = await createCompany();

    await db.transaction((tx) => startEnrich(tx, loman, t));

    expect(await activeJobs()).toEqual([
      {
        type: "enrich_dns",
        key: `flow:enrich_dns:${DOMAIN}`,
        node: "enrich_dns",
        companyId: loman.id,
        payload: { domain: DOMAIN },
      },
      {
        type: "enrich_http",
        key: `flow:enrich_http:${DOMAIN}`,
        node: "enrich_http",
        companyId: loman.id,
        payload: { domain: DOMAIN },
      },
    ]);
    expect((await companyRow(loman.id)).enrichRequestedAt).toEqual(t);
  });

  test("a second start while enrich_dns is queued queues nothing and keeps its payload", async () => {
    const loman = await createCompany();
    await db.transaction((tx) => startEnrich(tx, loman, t));
    const before = await db.select().from(jobs).orderBy(asc(jobs.idempotencyKey));

    await db.transaction((tx) => startEnrich(tx, loman, at(5)));

    const after = await db.select().from(jobs).orderBy(asc(jobs.idempotencyKey));
    expect(after.map((j) => [j.id, j.payload, j.createdAt])).toEqual(
      before.map((j) => [j.id, j.payload, j.createdAt]),
    );
    expect((await companyRow(loman.id)).enrichRequestedAt).toEqual(at(5));
  });

  test("http queues enrich_pages with the final URL, on the company's site or another company site; a site that never identifies one company or no final URL queues none", async () => {
    const loman = await createCompany();
    const charley = await createCompany("charley.example", "Charley");
    const happy = await createCompany("happy.example", "Happy");
    const biff = await createCompany("biff.example", "Biff");

    await land(loman, "enrich_http", { signals: [], finalUrl: `https://www.${DOMAIN}/` }, t);
    await land(charley, "enrich_http", { signals: [], finalUrl: "https://linktr.ee/charley" }, t);
    await land(happy, "enrich_http", { signals: [], finalUrl: null }, t);
    await land(biff, "enrich_http", { signals: [], finalUrl: "https://biff.io/" }, t);

    expect(await activeJobs()).toEqual([
      {
        type: "enrich_pages",
        key: "flow:enrich_pages:biff.example",
        node: "enrich_pages",
        companyId: biff.id,
        payload: { domain: "biff.example", baseUrl: "https://biff.io/" },
      },
      {
        type: "enrich_pages",
        key: `flow:enrich_pages:${DOMAIN}`,
        node: "enrich_pages",
        companyId: loman.id,
        payload: { domain: DOMAIN, baseUrl: `https://www.${DOMAIN}/` },
      },
    ]);
  });

  test("pages stores its signals, site pages and the site row with findings and feeds, and queues subdomains, jobs and github with the links it found", async () => {
    const loman = await createCompany();
    const feeds = Array.from({ length: 10 }, (_, i) => `https://${DOMAIN}/feed${i}.xml`);

    const jobId = await land(
      loman,
      "enrich_pages",
      {
        signals: [sig("pages", "Security")],
        pages: [
          { url: `https://${DOMAIN}/`, kind: "home", text: "Welcome" },
          { url: `https://${DOMAIN}/about`, kind: "about", text: "About Loman" },
        ],
        links: {
          careers: ["https://jobs.lever.co/loman"],
          github: ["https://github.com/loman"],
          status: [`https://status.${DOMAIN}/`],
        },
        orgData: [FULL],
        feeds,
      },
      t,
    );

    expect(await signalsOf(loman.id)).toEqual([{ step: "pages", key: "tech:security", jobId }]);
    const pages = await db
      .select({ url: companyPages.url, kind: companyPages.kind, source: companyPages.source })
      .from(companyPages)
      .where(eq(companyPages.companyId, loman.id))
      .orderBy(asc(companyPages.url));
    expect(pages).toEqual([
      { url: `https://${DOMAIN}/`, kind: "home", source: "site" },
      { url: `https://${DOMAIN}/about`, kind: "about", source: "site" },
    ]);
    const site = await siteRow(loman.id);
    expect(site?.landedAt).toEqual(t);
    expect(site?.data).toEqual({
      findings: expect.arrayContaining([
        expect.objectContaining({ kind: "team_size", value: { count: 12 } }),
        expect.objectContaining({ kind: "headquarters", value: { country: "PT" } }),
        expect.objectContaining({ kind: "founded", value: { year: 2019 } }),
        expect.objectContaining({
          kind: "leader",
          value: { name: "Willy Loman", role: "founder" },
        }),
      ]),
      feeds,
      keywords: [],
    });
    const chain = (await activeJobs()).filter((j) => j.type.startsWith("enrich_"));
    expect(chain).toEqual([
      {
        type: "enrich_github",
        key: `flow:enrich_github:${DOMAIN}`,
        node: "enrich_github",
        companyId: loman.id,
        payload: { domain: DOMAIN, name: NAME, githubLinks: ["https://github.com/loman"] },
      },
      {
        type: "enrich_jobs",
        key: `flow:enrich_jobs:${DOMAIN}`,
        node: "enrich_jobs",
        companyId: loman.id,
        payload: { domain: DOMAIN, name: NAME, careersLinks: ["https://jobs.lever.co/loman"] },
      },
      {
        type: "enrich_status",
        key: `flow:enrich_status:${DOMAIN}`,
        node: "enrich_status",
        companyId: loman.id,
        payload: { domain: DOMAIN, name: NAME, statusLinks: [`https://status.${DOMAIN}/`] },
      },
      {
        type: "enrich_subdomains",
        key: `flow:enrich_subdomains:${DOMAIN}`,
        node: "enrich_subdomains",
        companyId: loman.id,
        payload: { domain: DOMAIN },
      },
    ]);
  });

  test("a pages result stored without status links queues enrich_status with none", async () => {
    const loman = await createCompany();

    await land(loman, "enrich_pages", resultOf("enrich_pages", []), t);

    expect((await activeJobs()).find((j) => j.type === "enrich_status")?.payload).toEqual({
      domain: DOMAIN,
      name: NAME,
      statusLinks: [],
    });
  });

  test("an enrich_status landing stores its status_history signal under step status and stamps the step", async () => {
    const loman = await createCompany();
    const history = {
      step: "status",
      type: "status_history",
      value: {
        vendor: "statuspage",
        incidents30: 1,
        incidents90: 4,
        lastIncidentDays: null,
        longestHours90: null,
      },
      url: `https://status.${DOMAIN}/`,
      strength: "strong",
      observedAt: OBSERVED,
    } as const satisfies Signal;

    await land(loman, "enrich_status", { signals: [history] }, t);

    const [row] = await db.select().from(signals).where(eq(signals.companyId, loman.id));
    expect(row).toMatchObject({
      step: "status",
      type: "status_history",
      key: "status_history:",
      value: history.value,
    });
    const [stamped] = await db
      .select({ completedAt: enrichSteps.completedAt })
      .from(enrichSteps)
      .where(and(eq(enrichSteps.companyId, loman.id), eq(enrichSteps.step, "status")));
    expect(stamped?.completedAt).toEqual(t);

    await land(loman, "enrich_status", { signals: [] }, at(5));

    expect(await signalsOf(loman.id)).toEqual([]);
  });

  test("a rule on incidents90 scores a company once its status step landed", async () => {
    await db.insert(services).values({
      slug: "reliability",
      name: "reliability",
      pitch: "reliability pitch",
      priorityWeight: 1,
      active: true,
      activatedAt: ACTIVATED_AT,
      rules: [
        {
          id: "incidents",
          label: "Frequent incidents",
          kind: "signal",
          filter: 's.type == "status_history" && s.value.incidents90 >= 3',
          test: { op: "exists" },
          effect: { points: 30 },
        },
      ],
      llmThreshold: 25,
    });
    const history = (incidents90: number): Signal => ({
      step: "status",
      type: "status_history",
      value: {
        vendor: "statuspage",
        incidents30: 0,
        incidents90,
        lastIncidentDays: 3,
        longestHours90: 2,
      },
      url: `https://status.${DOMAIN}/`,
      strength: "strong",
      observedAt: OBSERVED,
    });
    const loman = await createCompany();
    const charley = await createCompany("charley.example", "Charley");
    await land(loman, "enrich_status", { signals: [history(4)] }, t);
    await land(charley, "enrich_status", { signals: [history(2)] }, t);

    await drainReevaluations(db, at(1));

    const scores = await db
      .select({ domain: companies.domain, score: ruleResults.score })
      .from(ruleResults)
      .innerJoin(companies, eq(companies.id, ruleResults.companyId))
      .orderBy(asc(companies.domain));
    expect(scores).toEqual([
      { domain: "charley.example", score: 0 },
      { domain: DOMAIN, score: 30 },
    ]);
  });

  test("the crawl's follow-ups search under the site's name", async () => {
    const acme = await createCompany("acme-tools.io", "acme-tools.io");
    const named = await createCompany("acme.example", "Acme");

    await land(acme, "enrich_pages", namedCrawl("Acme Tools"), t);
    await land(named, "enrich_pages", namedCrawl("Acme Tools"), t);

    const queued = await activeJobs();
    const payloadOf = (companyId: string, node: string) =>
      queued.find((j) => j.companyId === companyId && j.node === node)?.payload;
    expect(payloadOf(acme.id, "enrich_jobs")).toMatchObject({ name: "Acme Tools" });
    expect(payloadOf(acme.id, "enrich_github")).toMatchObject({ name: "Acme Tools" });
    expect(payloadOf(acme.id, "search")).toMatchObject({
      query: expect.stringMatching(/^"Acme Tools" acme-tools\.io /),
    });
    expect(payloadOf(named.id, "enrich_jobs")).toMatchObject({ name: "Acme" });
    expect(payloadOf(named.id, "enrich_github")).toMatchObject({ name: "Acme" });
    expect(payloadOf(named.id, "search")).toMatchObject({
      query: expect.stringMatching(/^"Acme" acme\.example /),
    });
  });

  test("a site page takes over a search page at its URL, and the crawl's pages replace its earlier ones", async () => {
    const loman = await createCompany();
    const shared = `https://${DOMAIN}/press`;
    await db.insert(companyPages).values([
      {
        companyId: loman.id,
        url: shared,
        kind: "search",
        source: "search",
        purpose: "company",
        text: "press",
      },
      {
        companyId: loman.id,
        url: "https://dir.example/loman",
        kind: "search",
        source: "search",
        purpose: "company",
        text: "dir",
      },
      { companyId: loman.id, url: `https://${DOMAIN}/old`, kind: "about", text: "old" },
    ]);

    await land(
      loman,
      "enrich_pages",
      {
        signals: [],
        pages: [{ url: shared, kind: "about", text: "Our press" }],
        links: { careers: [], github: [] },
      },
      t,
    );

    const pages = await db
      .select({ url: companyPages.url, source: companyPages.source, text: companyPages.text })
      .from(companyPages)
      .where(eq(companyPages.companyId, loman.id))
      .orderBy(asc(companyPages.url));
    expect(pages).toEqual([
      { url: "https://dir.example/loman", source: "search", text: "dir" },
      { url: shared, source: "site", text: "Our press" },
    ]);
  });

  test("pages starts a facts run when due and queues its facts and posts steps", async () => {
    const loman = await createCompany();
    const feed = `https://${DOMAIN}/feed.xml`;

    await land(
      loman,
      "enrich_pages",
      {
        signals: [],
        pages: [{ url: `https://${DOMAIN}/about`, kind: "about", text: "About Loman" }],
        links: { careers: [], github: [] },
        feeds: [feed],
      },
      t,
    );

    const [run] = await db.select().from(flowRuns).where(eq(flowRuns.companyId, loman.id));
    expect(run?.startedAt).toEqual(t);
    const queued = await activeJobs();
    expect(queued.map((j) => j.key)).toEqual(
      expect.arrayContaining([
        `flow:wikidata:${DOMAIN}`,
        `flow:search:${DOMAIN}`,
        `flow:feeds:${DOMAIN}`,
        `flow:hn:${DOMAIN}`,
      ]),
    );
    expect(queued.find((j) => j.type === "feed_fetch")?.payload).toEqual({
      urls: [feed],
      maxFeeds: 3,
      maxItems: 10,
      domain: DOMAIN,
    });
  });

  test("no run started queues no posts steps", async () => {
    const loman = await createCompany();
    await db.insert(flowRuns).values({ companyId: loman.id, startedAt: at(-60) });

    await land(loman, "enrich_pages", resultOf("enrich_pages", []), t);

    const keys = await queuedKeys();
    expect(keys).not.toContain(`flow:feeds:${DOMAIN}`);
    expect(keys).not.toContain(`flow:hn:${DOMAIN}`);
    expect(keys).not.toContain(`flow:wikidata:${DOMAIN}`);
    expect((await siteRow(loman.id))?.landedAt).toEqual(t);
  });

  test("every enrich node's signals replace only its own step's signals", async () => {
    const loman = await createCompany();
    const ids: Partial<Record<EnrichType, string>> = {};
    for (const type of ENRICH_TYPES) {
      ids[type] = await land(loman, type, resultOf(type, [sig(STEPS[type], `${type} one`)]), t);
    }

    for (const type of ENRICH_TYPES) {
      const later = await land(
        loman,
        type,
        resultOf(type, [sig(STEPS[type], `${type} two`)]),
        at(1),
      );
      ids[type] = later;
      const rows = await signalsOf(loman.id);
      expect(rows.filter((r) => r.step === STEPS[type])).toEqual([
        { step: STEPS[type], key: `tech:${type} two`, jobId: later },
      ]);
      expect(rows).toHaveLength(ENRICH_TYPES.length);
    }
    expect(
      (await db.select().from(enrichSteps).where(eq(enrichSteps.companyId, loman.id))).map((s) => [
        s.step,
        s.completedAt,
      ]),
    ).toEqual(expect.arrayContaining(ENRICH_TYPES.map((type) => [STEPS[type], at(1)])));
  });

  test("an enrich landing marks the company with evidence; after the pass last_enriched_at moves and the lead is due for fits", async () => {
    await db.insert(services).values({
      slug: "mail",
      name: "mail",
      pitch: "mail pitch",
      priorityWeight: 1,
      active: true,
      activatedAt: ACTIVATED_AT,
      rules: [MX_GOOGLE],
      llmThreshold: 25,
    });
    const loman = await createCompany();
    await factsDone(db, loman.id, at(-120));
    await db.transaction((tx) => ensureLead(tx, loman.id, at(-120)));
    await db
      .update(leads)
      .set({ fitsCheckedAt: at(-60) })
      .where(eq(leads.companyId, loman.id));

    await land(loman, "enrich_dns", { signals: [MX_GOOGLE_SIGNAL] }, t);

    expect(await markOf(loman.id)).toMatchObject({ requested: 1, done: 0, evidenceAt: t });
    expect((await companyRow(loman.id)).lastEnrichedAt).toBeNull();
    expect(await db.select().from(signalFirstSeen)).toEqual([]);
    expect(await sweepSettledFits(db, at(1))).toBe(0);

    await drainReevaluations(db, at(1));

    expect((await companyRow(loman.id)).lastEnrichedAt).toEqual(t);
    expect(await db.select({ key: signalFirstSeen.key }).from(signalFirstSeen)).toEqual([
      { key: "mx_provider:google" },
    ]);
    expect(await sweepSettledFits(db, at(2))).toBe(1);
  });

  test("a pages landing asks the pass for a merge; another enrich landing does not", async () => {
    const loman = await createCompany();
    const charley = await createCompany("charley.example", "Charley");

    await land(loman, "enrich_pages", resultOf("enrich_pages", []), t);
    await land(charley, "enrich_github", resultOf("enrich_github", []), t);

    expect(await markOf(loman.id)).toMatchObject({ requested: 1, mergeAt: 1, evidenceAt: t });
    expect(await markOf(charley.id)).toMatchObject({ requested: 1, mergeAt: null, evidenceAt: t });
  });

  test("a step whose company was deleted completes without effect", async () => {
    const loman = await createCompany();
    const job = await claimStep(loman, "enrich_pages", t);
    await db.delete(companies).where(eq(companies.id, loman.id));

    expect(
      await completeJob(
        db,
        job,
        {
          signals: [sig("pages", "Security")],
          pages: [{ url: `https://${DOMAIN}/`, kind: "home", text: "Welcome" }],
          links: { careers: [], github: [] },
        },
        { now: t },
      ),
    ).toBe("ok");

    expect(await db.select().from(signals)).toEqual([]);
    expect(await db.select().from(companyPages)).toEqual([]);
    expect(await activeJobs()).toEqual([]);
  });
});

describe("enrich flow: a failing follow-up", () => {
  afterEach(async () => {
    await db.execute(sql`DROP TRIGGER IF EXISTS willy_test_fault ON jobs`);
    await db.execute(sql`DROP FUNCTION IF EXISTS willy_test_fault()`);
  });

  test("a throw while queueing posts keeps the run and its facts steps", async () => {
    await db.execute(sql`CREATE OR REPLACE FUNCTION willy_test_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault queueing feeds'; END $$`);
    await db.execute(sql`CREATE TRIGGER willy_test_fault BEFORE INSERT ON jobs
      FOR EACH ROW WHEN (NEW.type = 'feed_fetch') EXECUTE FUNCTION willy_test_fault()`);
    const recorder = issueRecorder(db, silentLogger, () => t);
    const loman = await createCompany();

    await land(loman, "enrich_pages", resultOf("enrich_pages", []), t, { issues: recorder });

    const [run] = await db.select().from(flowRuns).where(eq(flowRuns.companyId, loman.id));
    expect(run?.startedAt).toEqual(t);
    const keys = await queuedKeys();
    expect(keys).toContain(`flow:wikidata:${DOMAIN}`);
    expect(keys).toContain(`flow:enrich_subdomains:${DOMAIN}`);
    expect(keys).not.toContain(`flow:hn:${DOMAIN}`);
    expect(await db.select().from(issues)).toMatchObject([
      { kind: "follow_up_failed", detail: { domain: DOMAIN, step: "posts" }, count: 1 },
    ]);
  });
});

describe("enrich flow: no completion waits on the company", () => {
  for (const type of ENRICH_TYPES) {
    test(`an ${type} completion commits while another transaction holds the company`, async () => {
      const loman = await createCompany();
      const job = await claimStep(loman, type, t);
      let outcome: unknown;

      await whileCompanyHeld(db, loman.id, async () => {
        outcome = await completeJob(db, job, resultOf(type, [sig(STEPS[type], "Rails")]), {
          now: t,
        });
      });

      expect(outcome).toBe("ok");
      expect(await signalsOf(loman.id)).toEqual([
        { step: STEPS[type], key: "tech:rails", jobId: job.id },
      ]);
    });
  }

  test("an enrich_pages landing for a company named by its domain commits while the company is held", async () => {
    const acme = await createCompany("acme-tools.io", "acme-tools.io");
    const job = await claimStep(acme, "enrich_pages", t);
    let outcome: unknown;

    await whileCompanyHeld(db, acme.id, async () => {
      outcome = await completeJob(db, job, namedCrawl("Acme Tools"), { now: t });
    });

    expect(outcome).toBe("ok");
    expect((await siteRow(acme.id))?.data).toMatchObject({ name: "Acme Tools" });
    expect((await companyRow(acme.id)).name).toBe("acme-tools.io");
  });

  test("an enrich_dns completion stores its addresses while another transaction holds the company, replaces the earlier ones and asks the pass for a merge", async () => {
    const loman = await createCompany();
    await land(
      loman,
      "enrich_dns",
      { signals: [], addresses: [{ host: DOMAIN, ip: "192.0.2.1" }] },
      t,
    );
    const job = await claimStep(loman, "enrich_dns", at(1));
    const addresses = [
      { host: `www.${DOMAIN}`, ip: "2001:db8::7" },
      { host: DOMAIN, ip: "3.120.4.5" },
    ];
    let outcome: unknown;

    await whileCompanyHeld(db, loman.id, async () => {
      outcome = await completeJob(db, job, { signals: [], addresses }, { now: at(1) });
    });

    expect(outcome).toBe("ok");
    const stored = await db
      .select({
        host: companyAddresses.host,
        ip: companyAddresses.ip,
        observedAt: companyAddresses.observedAt,
      })
      .from(companyAddresses)
      .where(eq(companyAddresses.companyId, loman.id))
      .orderBy(asc(companyAddresses.host), asc(companyAddresses.ip));
    expect(stored).toEqual([
      { host: DOMAIN, ip: "3.120.4.5", observedAt: at(1) },
      { host: `www.${DOMAIN}`, ip: "2001:db8::7", observedAt: at(1) },
    ]);
    expect(await markOf(loman.id)).toEqual(
      expect.objectContaining({ requested: 2, mergeAt: 2, evidenceAt: at(1) }),
    );
  });

  test("a pass merges cloud matches while another transaction holds the company's address rows", async () => {
    await db.insert(cloudRanges).values({
      provider: "aws",
      region: "eu-central-1",
      area: "EU",
      service: "AMAZON",
      prefix: "3.120.0.0/14",
    });
    const loman = await createCompany();
    await land(
      loman,
      "enrich_dns",
      { signals: [], addresses: [{ host: DOMAIN, ip: "3.120.4.5" }] },
      t,
    );
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT ip FROM company_addresses WHERE company_id = ${loman.id} FOR UPDATE`),
    );
    try {
      const pass = drainReevaluations(db, at(1));
      const late = Bun.sleep(2_000).then(() => "late");
      expect(await Promise.race([pass, late])).toBe(1);
    } finally {
      held.release();
      await held.done;
    }

    const cloud = await db
      .select({ key: signals.key })
      .from(signals)
      .where(and(eq(signals.companyId, loman.id), eq(signals.step, "cloud")));
    expect(cloud).toEqual([{ key: `cloud_host:aws|eu-central-1|${DOMAIN}` }]);
  });

  test("the crawl completing while an enrich_jobs step of the same company completes: both commit", async () => {
    const loman = await createCompany();
    const jobsJob = await claimStep(loman, "enrich_jobs", t);
    const pagesJob = await claimStep(loman, "enrich_pages", t);
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT id FROM jobs WHERE id = ${jobsJob.id} FOR UPDATE`),
    );
    let jobsLanding: Promise<unknown> = Promise.resolve();
    try {
      jobsLanding = completeJob(db, jobsJob, { signals: [sig("jobs", "Hiring")] }, { now: t });
      await lockWaits(db, 1, jobsLanding);

      const crawl = completeJob(
        db,
        pagesJob,
        {
          signals: [sig("pages", "Security")],
          pages: [{ url: `https://${DOMAIN}/`, kind: "home", text: "Welcome" }],
          links: { careers: ["https://jobs.lever.co/loman"], github: [] },
        },
        { now: t },
      );
      const late = Bun.sleep(2_000).then(() => "late");
      expect(await Promise.race([crawl, late])).toBe("ok");
    } finally {
      held.release();
      await held.done;
    }

    expect(await jobsLanding).toBe("ok");
    expect((await signalsOf(loman.id)).map((s) => s.step)).toEqual(["jobs", "pages"]);
  });

  test("enrich_dns and enrich_http with shared hosting keys landing together both commit with both signal sets", async () => {
    const loman = await createCompany();
    const hosting = (step: Signal["step"], provider: string): Signal => ({
      step,
      type: "hosting",
      value: { provider, host: DOMAIN },
      url: `https://${DOMAIN}`,
      strength: "medium",
      observedAt: OBSERVED,
    });
    const dns = await claimStep(loman, "enrich_dns", t);
    const http = await claimStep(loman, "enrich_http", t);
    const outcomes: unknown[] = [];

    await whileCompanyHeld(db, loman.id, async () => {
      outcomes.push(
        ...(await Promise.all([
          completeJob(
            db,
            dns,
            { signals: [hosting("dns", "Vercel"), MX_GOOGLE_SIGNAL, hosting("dns", "Fly")] },
            { now: t },
          ),
          completeJob(
            db,
            http,
            { signals: [hosting("http", "Fly"), hosting("http", "Vercel")], finalUrl: null },
            { now: t },
          ),
        ])),
      );
    });

    expect(outcomes).toEqual(["ok", "ok"]);
    expect((await signalsOf(loman.id)).map((s) => `${s.step} ${s.key}`)).toEqual([
      `dns hosting:fly|${DOMAIN}`,
      `dns hosting:vercel|${DOMAIN}`,
      "dns mx_provider:google",
      `http hosting:fly|${DOMAIN}`,
      `http hosting:vercel|${DOMAIN}`,
    ]);
  });
});

describe("enrich flow: the rules sweep", () => {
  test("the rules sweep does not pick a company only because its lead was never evaluated", async () => {
    const loman = await createCompany();
    await db.transaction((tx) => ensureLead(tx, loman.id, t));
    await db.insert(signals).values({
      companyId: loman.id,
      step: "dns",
      type: "mx_provider",
      value: { provider: "Google" },
      url: `https://${DOMAIN}`,
      strength: "medium",
      observedAt: t,
      key: "mx_provider:google",
    });

    expect(await sweepRules(db, t)).toBe(0);
  });
});
