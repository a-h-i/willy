import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type LeadStatus, RUN_DAYS, type Rule, type Signal, signalKey } from "@willy/shared";
import { and, eq, inArray } from "drizzle-orm";
import { refreshArgs, summaryLines } from "../src/cli/prospects-refresh";
import type { Db } from "../src/db/client";
import {
  companies,
  companyResearch,
  enrichSteps,
  fits,
  flowResults,
  flowRuns,
  jobs,
  leads,
  leadTransitions,
  services,
  signals,
} from "../src/db/schema";
import { BACKFILL_PRIORITY } from "../src/flows/backfill";
import { enqueueStep } from "../src/flows/enqueue";
import { refreshProspects } from "../src/leads/refresh-prospects";
import { sweepSettledFits } from "../src/qualify/sweep";
import { queueResearch } from "../src/research/queue";
import { evaluateCompany } from "../src/rules/evaluate";
import { putLlmSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  insertFit,
  queueCrawl,
  resetDb,
  sessionFor,
  testDb,
} from "./helpers";

let db: Db;
const t = new Date("2026-12-01T10:00:00.000Z");
const HOUR_MS = 3_600_000;
const at = (offsetMs: number) => new Date(t.getTime() + offsetMs);

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  evidence: "MX 1 aspmx.l.google.example",
  observedAt: "2026-12-01T08:00:00.000Z",
};

/** A crawled company with a lead in `status`, contacted once when the status is past `contacted`. */
async function leadIn(
  domain: string,
  status: LeadStatus = "new",
  score: number | null = null,
  crawled = true,
) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  if (crawled) {
    await db
      .insert(enrichSteps)
      .values({ companyId: row.id, step: "pages", completedAt: at(-2 * HOUR_MS) });
  }
  await db.insert(leads).values({ companyId: row.id, status, statusAt: at(-HOUR_MS), score });
  if (status === "contacted") {
    await db
      .insert(leadTransitions)
      .values({ companyId: row.id, toStatus: "contacted", actor: "user", at: at(-HOUR_MS) });
  }
  return row;
}

async function mailService() {
  const [row] = await db
    .insert(services)
    .values({
      slug: "mail",
      name: "mail",
      pitch: "mail pitch",
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      priorityWeight: 1,
      active: true,
      rules: [MX_GOOGLE],
      llmThreshold: 25,
      activatedAt: ACTIVATED_AT,
    })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** Gives the company a Google MX signal and evaluates its rules. */
async function passRules(companyId: string) {
  await db.insert(signals).values({
    companyId,
    step: MX.step,
    type: MX.type,
    value: MX.value,
    url: MX.url,
    strength: MX.strength,
    evidence: MX.evidence ?? null,
    observedAt: new Date(MX.observedAt),
    key: signalKey(MX),
  });
  await db.transaction((tx) => evaluateCompany(tx, companyId, at(-2 * HOUR_MS)));
}

async function fitAt(companyId: string, serviceId: string, promptVersion: string) {
  await insertFit(db, {
    companyId,
    serviceId,
    score: 60,
    rationale: [{ text: "Uses Google mail.", citationKeys: [] }],
    disqualifiers: [],
    citations: [],
    ruleScore: 30,
    model: "qwen3:32b",
    promptVersion,
    createdAt: at(-HOUR_MS),
  });
}

const jobsOf = (types: string[]) =>
  db
    .select({
      type: jobs.type,
      companyId: jobs.companyId,
      key: jobs.idempotencyKey,
      priority: jobs.priority,
    })
    .from(jobs)
    .where(and(inArray(jobs.type, types), inArray(jobs.status, ["queued", "leased"])))
    .orderBy(jobs.idempotencyKey);

const opts = (flows: Parameters<typeof refreshProspects>[2]["flows"], more = {}) => ({
  flows,
  limit: 200,
  dryRun: false,
  ...more,
});

const NONE = { queued: 0, alreadyQueued: 0, deferred: 0, skipped: 0, failed: 0 };
const DAY_MS = 24 * HOUR_MS;

const runStart = async (companyId: string) =>
  (await db.select().from(flowRuns).where(eq(flowRuns.companyId, companyId)))[0]?.startedAt ?? null;

const currentFitOf = async (companyId: string) =>
  (await db.select().from(fits).where(eq(fits.companyId, companyId)))[0];

const fitTriggers = async () =>
  (await db.select().from(jobs).where(eq(jobs.type, "qualify_fit"))).map(
    (j) => (j.payload as { trigger?: string }).trigger,
  );

/** Ends every queued or leased job of the company, as if its steps landed with nothing new. */
async function landAll(companyId: string) {
  await db
    .update(jobs)
    .set({ status: "done" })
    .where(and(eq(jobs.companyId, companyId), inArray(jobs.status, ["queued", "leased"])));
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("prospects refresh: who it touches", () => {
  test("a contacted, a disqualified and a do-not-contact lead are never queued", async () => {
    const loman = await leadIn("loman.example");
    await leadIn("biff.example", "contacted");
    await leadIn("happy.example", "disqualified");
    await leadIn("charley.example", "do_not_contact");

    const out = await refreshProspects(db, t, opts(["signals", "facts"]));

    expect(out.signals).toEqual({ ...NONE, queued: 1 });
    expect(out.facts).toEqual({ ...NONE, queued: 1 });
    const touched = new Set(
      (await jobsOf(["enrich_dns", "wikidata_lookup"])).map((j) => j.companyId),
    );
    expect([...touched]).toEqual([loman.id]);
  });

  test("a cold lead and a contacted lead re-qualified since are refreshed", async () => {
    const cold = await leadIn("cold.example", "cold");
    const back = await leadIn("back.example", "contacted");
    await db.update(leads).set({ status: "new" }).where(eq(leads.companyId, back.id));
    await db.insert(leadTransitions).values({
      companyId: back.id,
      fromStatus: "contacted",
      toStatus: "new",
      actor: "user",
      reset: true,
      at: at(-1),
    });

    const out = await refreshProspects(db, t, opts(["signals"]));

    expect(out.signals).toEqual({ ...NONE, queued: 2 });
    const touched = new Set((await jobsOf(["enrich_dns"])).map((j) => j.companyId));
    expect(touched).toEqual(new Set([cold.id, back.id]));
  });

  test("--signals queues the lead page's refresh at background priority", async () => {
    const loman = await leadIn("loman.example");

    expect((await refreshProspects(db, t, opts(["signals"]))).signals).toEqual({
      ...NONE,
      queued: 1,
    });

    expect(await jobsOf(["enrich_dns", "enrich_http"])).toEqual([
      {
        type: "enrich_dns",
        companyId: loman.id,
        key: "flow:enrich_dns:loman.example",
        priority: BACKFILL_PRIORITY,
      },
      {
        type: "enrich_http",
        companyId: loman.id,
        key: "flow:enrich_http:loman.example",
        priority: BACKFILL_PRIORITY,
      },
    ]);
    const [company] = await db.select().from(companies).where(eq(companies.id, loman.id));
    expect(company?.enrichRequestedAt).toEqual(t);
  });

  test("a company that already has the job queued is skipped and counted as already queued", async () => {
    const loman = await leadIn("loman.example");
    await leadIn("biff.example");
    await db.transaction((tx) =>
      enqueueStep(tx, loman, "enrich_dns", "enrich_dns", { domain: loman.domain }, at(-1)),
    );

    const out = await refreshProspects(db, t, opts(["signals"]));

    expect(out.signals).toEqual({ ...NONE, queued: 1, alreadyQueued: 1 });
    const dns = await jobsOf(["enrich_dns"]);
    expect(dns.map((j) => [j.key, j.priority])).toEqual([
      ["flow:enrich_dns:biff.example", BACKFILL_PRIORITY],
      ["flow:enrich_dns:loman.example", 0],
    ]);
  });

  test("--dry-run queues nothing and reports the counts", async () => {
    const loman = await leadIn("loman.example");
    await leadIn("biff.example");
    await db.transaction((tx) =>
      enqueueStep(tx, loman, "enrich_dns", "enrich_dns", { domain: loman.domain }, at(-1)),
    );
    const before = await jobsOf(["enrich_dns", "enrich_http", "wikidata_lookup"]);

    const out = await refreshProspects(db, t, opts(["signals", "facts"], { dryRun: true }));

    expect(out.signals).toEqual({ ...NONE, queued: 1, alreadyQueued: 1 });
    expect(out.facts).toEqual({ ...NONE, queued: 2 });
    expect(await jobsOf(["enrich_dns", "enrich_http", "wikidata_lookup"])).toEqual(before);
  });

  test("--limit 1 queues one, the best lead first", async () => {
    await leadIn("biff.example", "new", 20);
    const happy = await leadIn("happy.example", "ready", 80);
    await leadIn("loman.example");

    const out = await refreshProspects(db, t, opts(["signals"], { limit: 1 }));

    expect(out.signals).toEqual({ ...NONE, queued: 1 });
    expect((await jobsOf(["enrich_dns"])).map((j) => j.companyId)).toEqual([happy.id]);
  });
});

describe("prospects refresh: fits", () => {
  test("--fits --version v1 queues only prospects whose current fit is not v1, at background priority", async () => {
    const mail = await mailService();
    const loman = await leadIn("loman.example");
    const happy = await leadIn("happy.example");
    for (const c of [loman, happy]) await passRules(c.id);
    await fitAt(loman.id, mail, "qualify-v0");
    await fitAt(happy.id, mail, "v1");

    const out = await refreshProspects(db, t, opts(["fits"], { version: "v1" }));

    expect(out.fits).toEqual({ ...NONE, queued: 1 });
    const fitJobs = await jobsOf(["qualify_fit"]);
    expect(fitJobs.map((j) => [j.key, j.priority])).toEqual([
      [`fit:${loman.id}:${mail}`, BACKFILL_PRIORITY],
    ]);
  });

  test("--fits queues a fresh fit for each passing service, even over a current fit", async () => {
    const mail = await mailService();
    const loman = await leadIn("loman.example");
    const biff = await leadIn("biff.example");
    await passRules(loman.id);
    await passRules(biff.id);
    await fitAt(loman.id, mail, "v1");
    await db.update(leads).set({ status: "contacted" }).where(eq(leads.companyId, biff.id));

    const out = await refreshProspects(db, t, opts(["fits"]));

    expect(out.fits).toEqual({ ...NONE, queued: 1 });
    expect((await jobsOf(["qualify_fit"])).map((j) => j.key)).toEqual([`fit:${loman.id}:${mail}`]);
  });

  test("a refreshed fit carries the refreshed trigger", async () => {
    await mailService();
    const loman = await leadIn("loman.example");
    await passRules(loman.id);

    await refreshProspects(db, t, opts(["fits"]));

    expect(await fitTriggers()).toEqual(["refreshed"]);
  });

  test("with --facts, a fit is deferred until the facts land, then the settled sweep queues it", async () => {
    const mail = await mailService();
    const loman = await leadIn("loman.example");
    await passRules(loman.id);
    await fitAt(loman.id, mail, "v1");

    const out = await refreshProspects(db, t, opts(["facts", "fits"]));

    expect(out.facts).toEqual({ ...NONE, queued: 1 });
    expect(out.fits).toEqual({ ...NONE, deferred: 1 });
    expect(await jobsOf(["qualify_fit"])).toEqual([]);
    expect((await currentFitOf(loman.id))?.staleAt).toEqual(t);

    const later = at(2 * HOUR_MS);
    expect(await sweepSettledFits(db, later)).toBe(0);
    await landAll(loman.id);
    await drainReevaluations(db, later);
    expect(await sweepSettledFits(db, later)).toBe(1);
    expect((await jobsOf(["qualify_fit"])).map((j) => j.key)).toEqual([`fit:${loman.id}:${mail}`]);
  });

  test("with --signals, a fit is deferred behind the enrichment the same way", async () => {
    const mail = await mailService();
    const loman = await leadIn("loman.example");
    await passRules(loman.id);
    await fitAt(loman.id, mail, "v1");
    await db.insert(flowRuns).values({ companyId: loman.id, startedAt: at(-DAY_MS) });

    const out = await refreshProspects(db, t, opts(["signals", "fits"]));

    expect(out.fits).toEqual({ ...NONE, deferred: 1 });
    expect(await jobsOf(["qualify_fit"])).toEqual([]);
    const later = at(10 * 60_000);
    expect(await sweepSettledFits(db, later)).toBe(0);
    await landAll(loman.id);
    expect(await sweepSettledFits(db, later)).toBe(1);
  });
});

describe("prospects refresh: facts and runs", () => {
  test("--facts restarts a run under 90 days old; --runs leaves it alone", async () => {
    const loman = await leadIn("loman.example");
    await db.insert(flowRuns).values({ companyId: loman.id, startedAt: at(-10 * DAY_MS) });

    expect((await refreshProspects(db, t, opts(["runs"]))).runs).toEqual(NONE);
    expect(await runStart(loman.id)).toEqual(at(-10 * DAY_MS));

    expect((await refreshProspects(db, t, opts(["facts"]))).facts).toEqual({ ...NONE, queued: 1 });
    expect(await runStart(loman.id)).toEqual(t);
    expect((await jobsOf(["wikidata_lookup"])).map((j) => j.key)).toEqual([
      "flow:wikidata:loman.example",
    ]);
  });

  test("--facts skips a company that was never crawled", async () => {
    await leadIn("loman.example", "new", null, false);

    expect((await refreshProspects(db, t, opts(["facts"]))).facts).toEqual(NONE);
    expect(await jobsOf(["wikidata_lookup"])).toEqual([]);
  });

  test("with --signals, --facts expires the run so the new crawl starts it", async () => {
    const loman = await leadIn("loman.example");
    await db.insert(flowRuns).values({ companyId: loman.id, startedAt: at(-10 * DAY_MS) });

    const out = await refreshProspects(db, t, opts(["signals", "facts"]));

    expect(out.facts).toEqual({ ...NONE, queued: 1 });
    expect(await jobsOf(["wikidata_lookup"])).toEqual([]);
    const expired = await runStart(loman.id);
    expect(expired?.getTime()).toBeLessThan(t.getTime() - RUN_DAYS * DAY_MS);

    const workerId = (await createWorkerToken(db, "w1")).id;
    const crawled = at(HOUR_MS);
    await queueCrawl(db, "loman.example", crawled);
    const [pages] = await claimFor(db, workerId, [...JOBS.enrich_pages.requires], 1, 60, {
      now: crawled,
    });
    if (!pages) throw new Error("pages not claimed");
    const result = {
      signals: [],
      pages: [{ url: "https://loman.example/about", kind: "about", text: "Loman sells." }],
      links: { careers: [], github: [] },
      orgData: [],
    };
    expect(await completeJob(db, pages, result, { now: crawled })).toBe("ok");

    expect(await runStart(loman.id)).toEqual(crawled);
    expect((await jobsOf(["wikidata_lookup"])).map((j) => j.key)).toEqual([
      "flow:wikidata:loman.example",
    ]);
  });
});

describe("prospects refresh: the status step", () => {
  test("--signals reaches enrich_status through the crawl", async () => {
    const loman = await leadIn("loman.example");
    await refreshProspects(db, t, opts(["signals"]));
    const workerId = (await createWorkerToken(db, "w1")).id;
    const claim = async (type: "enrich_http" | "enrich_pages") => {
      const claimed = await claimFor(db, workerId, [...JOBS[type].requires], 20, 60, { now: t });
      const job = claimed.find((j) => j.type === type);
      if (!job) throw new Error(`${type} not claimed`);
      return job;
    };

    const http = await claim("enrich_http");
    expect(
      await completeJob(db, http, { signals: [], finalUrl: "https://loman.example/" }, { now: t }),
    ).toBe("ok");
    const pages = await claim("enrich_pages");
    const links = { careers: [], github: [], status: ["https://status.loman.example/"] };
    expect(await completeJob(db, pages, { signals: [], pages: [], links }, { now: t })).toBe("ok");

    expect(await jobsOf(["enrich_status"])).toMatchObject([
      { companyId: loman.id, key: "flow:enrich_status:loman.example" },
    ]);
  });
});

describe("prospects refresh: research", () => {
  test("--research queues research for due prospects only", async () => {
    await mailService();
    const loman = await leadIn("loman.example");
    const howard = await leadIn("howard.example");
    for (const company of [loman, howard]) {
      await db.insert(flowRuns).values({ companyId: company.id, startedAt: at(-2 * HOUR_MS) });
      await passRules(company.id);
    }
    await db.insert(companyResearch).values({
      companyId: howard.id,
      status: "done",
      provider: "deepseek",
      model: "deepseek-flash",
      brief: "## Company\nHoward.",
      createdAt: at(-HOUR_MS),
      finishedAt: at(-HOUR_MS),
      expiresAt: at(29 * DAY_MS),
    });
    await db.insert(flowResults).values({
      companyId: howard.id,
      node: "traits",
      data: { researchId: (await db.select().from(companyResearch))[0]?.id, traits: [] },
      landedAt: at(-HOUR_MS),
    });

    expect((await refreshProspects(db, t, opts(["research"]))).research).toBeUndefined();
    expect(await jobsOf(["research"])).toHaveLength(0);

    await putLlmSettings(db, { research: { provider: "deepseek", model: "deepseek-flash" } }, t);
    const workerId = (await createWorkerToken(db, "w1")).id;
    await sessionFor(db, workerId, ["llm:deepseek:deepseek-flash:search"], { now: t });

    const dry = await refreshProspects(db, t, opts(["research"], { dryRun: true }));
    expect(dry.research).toEqual({ ...NONE, queued: 1 });
    expect(await jobsOf(["research"])).toHaveLength(0);

    const out = await refreshProspects(db, t, opts(["research"]));
    expect(out.research).toEqual({ ...NONE, queued: 1 });
    expect(await jobsOf(["research"])).toMatchObject([
      { companyId: loman.id, priority: BACKFILL_PRIORITY },
    ]);
  });

  test("--research records a failed research first and queues nothing for it", async () => {
    await mailService();
    const loman = await leadIn("loman.example");
    await db.insert(flowRuns).values({ companyId: loman.id, startedAt: at(-5 * HOUR_MS) });
    await passRules(loman.id);
    const model = { provider: "deepseek", model: "deepseek-flash" } as const;
    await putLlmSettings(db, { research: model }, at(-6 * HOUR_MS));
    await db.transaction((tx) => queueResearch(tx, loman, model, at(-4 * HOUR_MS), 0));
    await db
      .update(jobs)
      .set({ status: "failed", lastError: "boom", updatedAt: at(-HOUR_MS) })
      .where(eq(jobs.type, "research"));
    const workerId = (await createWorkerToken(db, "w1")).id;
    await sessionFor(db, workerId, ["llm:deepseek:deepseek-flash:search"], { now: t });

    const out = await refreshProspects(db, t, opts(["research"]));

    expect(out.research).toEqual(NONE);
    expect(await jobsOf(["research"])).toHaveLength(0);
    expect(await db.select().from(companyResearch)).toMatchObject([{ status: "failed" }]);
  });

  test("with no research model the summary says research is off", () => {
    expect(summaryLines({}, false, ["research"])).toEqual([
      "research: off, no research model is set",
    ]);
  });
});

describe("prospects refresh: the command line", () => {
  test("no flow flag is a usage error", () => {
    expect(refreshArgs([])).toBeNull();
    expect(refreshArgs(["--"])).toBeNull();
    expect(refreshArgs(["--limit", "5"])).toBeNull();
    expect(refreshArgs(["--dry-run"])).toBeNull();
  });

  test("--version without --fits, or without a value, is a usage error", () => {
    expect(refreshArgs(["--signals", "--version", "v1"])).toBeNull();
    expect(refreshArgs(["--fits", "--version"])).toBeNull();
    expect(refreshArgs(["--fits", "--version", "--limit", "5"])).toBeNull();
    expect(refreshArgs(["--fits", "--version", "v1", "--version", "v2"])).toBeNull();
  });

  test("a bad limit or an unknown flag is a usage error", () => {
    expect(refreshArgs(["--signals", "--limit", "0"])).toBeNull();
    expect(refreshArgs(["--signals", "--limit", "ten"])).toBeNull();
    expect(refreshArgs(["--signals", "--limit"])).toBeNull();
    expect(refreshArgs(["--signals", "--force"])).toBeNull();
    expect(refreshArgs(["signals"])).toBeNull();
  });

  test("flags parse with a limit of 200 by default", () => {
    expect(refreshArgs(["--", "--fits", "--version", "v1", "--signals"])).toEqual({
      flows: ["signals", "fits"],
      version: "v1",
      limit: 200,
      dryRun: false,
    });
    expect(refreshArgs(["--contacts", "--limit", "5", "--dry-run"])).toEqual({
      flows: ["contacts"],
      limit: 5,
      dryRun: true,
    });
  });

  test("--all expands to every flow", () => {
    expect(refreshArgs(["--all"])).toEqual({
      flows: ["signals", "facts", "runs", "contacts", "research", "fits"],
      limit: 200,
      dryRun: false,
    });
    expect(refreshArgs(["--all", "--version", "v1"])?.version).toBe("v1");
  });

  test("the summary has one line per flow with its counts", () => {
    const counts = { queued: 3, alreadyQueued: 1, deferred: 0, skipped: 2, failed: 0 };
    expect(
      summaryLines({ signals: counts, fits: { ...counts, deferred: 4, failed: 1 } }, false),
    ).toEqual([
      "signals: 3 queued, 1 already queued, 2 skipped",
      "fits: 3 queued, 1 already queued, 4 deferred, 2 skipped, 1 failed",
    ]);
    expect(summaryLines({ facts: counts }, true)).toEqual([
      "facts: 3 would be queued, 1 already queued, 2 skipped",
    ]);
  });
});
