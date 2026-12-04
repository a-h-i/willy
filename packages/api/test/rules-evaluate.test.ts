import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type Rule, type Service, type Signal, signalKey } from "@willy/shared";
import { type EvalSignal, evaluateRules } from "@willy/shared/cel";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companyIndustries,
  companyResearch,
  companySources,
  fits,
  industryAnchors,
  leads,
  reevaluations,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
  sources,
} from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { noIssues } from "../src/issues/record";
import { complete } from "../src/jobs/queue";
import { setFlag } from "../src/leads/actions";
import { reevaluateRound } from "../src/reevaluation/loop";
import { requestReevaluation } from "../src/reevaluation/mark";
import { evaluateCompany, evaluationInputs } from "../src/rules/evaluate";
import { sweepRules } from "../src/rules/sweep";
import { editService, setServiceState } from "../src/services/commands";
import { STARTER_RULES } from "../src/services/seed";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  applierOf,
  captureLogs,
  claimFor,
  drainReevaluations,
  insertFit,
  resetDb,
  serviceStamp,
  testDb,
  webActor,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00Z");

/** A wall-clock time offset from now, since service edits stamp `rulesUpdatedAt` with the real clock. */
const fromNow = (ms: number) => new Date(Date.now() + ms);

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const TWO_TECHS: Rule = {
  id: "two-techs",
  label: "Two technologies",
  kind: "signal",
  filter: 's.type == "tech"',
  test: { op: "atLeast", n: 2 },
  effect: { points: 20 },
};

function service(slug: string, rules: Rule[], overrides: Partial<Service> = {}): Service {
  return {
    slug,
    name: slug,
    pitch: "",
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 1,
    active: true,
    rules,
    llmThreshold: 25,
    ...overrides,
  };
}

async function createService(input: Service) {
  const [row] = await db
    .insert(services)
    .values({ ...input, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

async function createCompany(domain: string, name: string) {
  const [row] = await db.insert(companies).values({ domain, name }).returning();
  if (!row) throw new Error("company not created");
  return row;
}

function mx(provider: string, observedAt = "2026-12-01T09:00:00.000Z"): Signal {
  return {
    step: "dns",
    type: "mx_provider",
    value: { provider },
    url: "https://loman.example",
    strength: "medium",
    observedAt,
  };
}

function tech(step: Signal["step"], name: string, observedAt: string): Signal {
  return {
    step,
    type: "tech",
    value: { name },
    url: "https://loman.example",
    strength: "medium",
    observedAt,
  };
}

/** Stores signals for a company directly, with first-seen at each signal's observed time. */
async function storeSignals(companyId: string, list: Signal[]) {
  const rows = list.map((s) => ({
    companyId,
    step: s.step,
    type: s.type,
    value: s.value,
    url: s.url,
    strength: s.strength,
    observedAt: new Date(s.observedAt),
    key: signalKey(s),
  }));
  await db.insert(signals).values(rows);
  await db
    .insert(signalFirstSeen)
    .values(rows.map((r) => ({ companyId, key: r.key, firstSeenAt: r.observedAt })))
    .onConflictDoNothing();
}

/** Lands a dns step of the company with these signals; the re-evaluation is left to the caller. */
async function runDns(domain: string, result: Signal[], logger: Logger = silentLogger) {
  const [company] = await db
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(eq(companies.domain, domain));
  if (!company) throw new Error(`no company ${domain}`);
  await db.transaction((tx) => enqueueStep(tx, company, "enrich_dns", "enrich_dns", { domain }, t));
  const claimed = await claimFor(db, workerId, [...JOBS.enrich_dns.requires], 10, 60, { now: t });
  const job = claimed.find((j) => j.type === "enrich_dns");
  if (!job) throw new Error("dns job not claimed");
  expect(
    await complete(
      db,
      job.id,
      job.leaseToken,
      { signals: result },
      applierOf("enrich_dns", logger),
      {
        now: t,
      },
    ),
  ).toBe("ok");
}

function evaluate(companyId: string, now = t) {
  return db.transaction((tx) => evaluateCompany(tx, companyId, now));
}

async function resultsOf(companyId: string) {
  return db
    .select({
      serviceId: ruleResults.serviceId,
      score: ruleResults.score,
      passed: ruleResults.passed,
    })
    .from(ruleResults)
    .where(eq(ruleResults.companyId, companyId))
    .orderBy(ruleResults.score);
}

async function leadOf(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  return row;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("evaluateCompany", () => {
  test("a rule whose pattern fails at evaluation logs one warning with ids only", async () => {
    const broken: Rule = {
      ...MX_GOOGLE,
      id: "broken",
      filter: 's.value.provider.matches("(" + "google")',
    };
    const serviceId = await createService(service("mail", [MX_GOOGLE, broken]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google"), mx("Microsoft", "2026-12-01T09:30:00.000Z")]);
    const { logger, records } = captureLogs();

    await db.transaction((tx) => evaluateCompany(tx, loman.id, t, { logger }));

    const warnings = records().filter((r) => r.level === "WARN" || r.level === 40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ serviceId, ruleIndex: 1 });
    expect((await resultsOf(loman.id))[0]?.score).toBe(30);
  });

  test("the pass after an enrich landing writes rule results for every active service", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const empty = await createService(service("empty", []));
    const loman = await createCompany("loman.example", "Loman Brothers");

    await runDns("loman.example", [mx("Google")]);
    await drainReevaluations(db, t);

    expect(await resultsOf(loman.id)).toEqual([
      { serviceId: empty, score: 0, passed: false },
      { serviceId: mail, score: 30, passed: true },
    ]);
    expect((await leadOf(loman.id))?.rulesEvaluatedAt).toEqual(t);
  });

  test("flagged signals do not count", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await db.insert(signalFlags).values({
      companyId: loman.id,
      signalKey: signalKey(mx("Google")),
      signalType: "mx_provider",
    });

    await runDns("loman.example", [mx("Google")]);
    await drainReevaluations(db, t);

    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 0, passed: false }]);
  });

  test("inactive service has no rule result", async () => {
    const active = await createService(service("mail", [MX_GOOGLE]));
    await createService(service("dormant", [MX_GOOGLE], { active: false }));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);

    await evaluate(loman.id);

    expect(await resultsOf(loman.id)).toEqual([{ serviceId: active, score: 30, passed: true }]);
  });

  test("the same key under two steps counts once, at its newest observation", async () => {
    await createService(service("stack", [TWO_TECHS]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [
      tech("http", "Rails", "2026-11-01T00:00:00.000Z"),
      tech("pages", "rails", "2026-11-20T00:00:00.000Z"),
    ]);

    const inputs = await evaluationInputs(db, loman.id);
    await evaluate(loman.id);

    expect(inputs.signals).toHaveLength(1);
    expect(inputs.signals[0]?.observedAt).toBe("2026-11-20T00:00:00.000Z");
    expect(inputs.signals[0]?.firstSeenAt).toBe("2026-11-01T00:00:00.000Z");
    expect((await resultsOf(loman.id))[0]?.score).toBe(0);
  });

  test("evaluation leaves a user's status untouched", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    const decidedAt = new Date("2026-11-30T08:00:00Z");
    await db.insert(leads).values({
      companyId: loman.id,
      status: "disqualified",
      statusAt: decidedAt,
      userActedAt: decidedAt,
    });

    await evaluate(loman.id);

    expect(await leadOf(loman.id)).toEqual(
      expect.objectContaining({
        status: "disqualified",
        statusAt: decidedAt,
        userActedAt: decidedAt,
        rulesEvaluatedAt: t,
      }),
    );
  });
});

describe("industry rules", () => {
  test('"health-and-care" in company.industries matches a tagged company and not an untagged one', async () => {
    const health = await createService(
      service("health", [
        {
          id: "health",
          label: "Health and care",
          kind: "fact",
          expr: '"health-and-care" in company.industries',
          effect: { points: 30 },
        },
      ]),
    );
    const [anchor] = await db
      .insert(industryAnchors)
      .values({
        key: "health-and-care",
        label: "Health and care",
        description: "Hospitals and clinics",
        createdAt: t,
        updatedAt: t,
      })
      .returning();
    if (!anchor) throw new Error("anchor not created");
    const tagged = await createCompany("loman.example", "Loman Brothers");
    const untagged = await createCompany("wagner.example", "Wagner");
    await db
      .insert(companyIndustries)
      .values({ companyId: tagged.id, anchorId: anchor.id, score: 0.5 });

    await evaluate(tagged.id);
    await evaluate(untagged.id);

    expect((await evaluationInputs(db, tagged.id)).industries).toEqual(["health-and-care"]);
    expect(await resultsOf(tagged.id)).toEqual([{ serviceId: health, score: 30, passed: true }]);
    expect(await resultsOf(untagged.id)).toEqual([{ serviceId: health, score: 0, passed: false }]);
  });
});

describe("fits due after evaluation", () => {
  /** Stores a current fit of the company for the service. */
  async function fitFor(companyId: string, serviceId: string) {
    await insertFit(db, {
      companyId,
      serviceId,
      score: 72,
      rationale: [],
      disqualifiers: [],
      citations: [],
      ruleScore: 30,
      model: "qwen3:32b",
      promptVersion: "qualify-v2",
      createdAt: t,
    });
  }

  test("a prospect that already has a current fit for every passing service is not marked due", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const stack = await createService(service("stack", [MX_GOOGLE]));
    await createService(service("picky", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id);
    await fitFor(loman.id, mail);
    await fitFor(loman.id, stack);
    await db.update(leads).set({ fitsCheckedAt: t }).where(eq(leads.companyId, loman.id));

    await evaluate(loman.id, new Date(t.getTime() + 60_000));
    expect((await leadOf(loman.id))?.fitsCheckedAt).toEqual(t);

    await db
      .update(fits)
      .set({ supersededAt: t })
      .where(and(eq(fits.companyId, loman.id), eq(fits.serviceId, stack)));
    await evaluate(loman.id, new Date(t.getTime() + 120_000));
    expect((await leadOf(loman.id))?.fitsCheckedAt).toBeNull();
  });

  async function fitReasons(companyId: string) {
    return db
      .select({ serviceId: ruleResults.serviceId, fitReason: ruleResults.fitReason })
      .from(ruleResults)
      .where(eq(ruleResults.companyId, companyId));
  }

  test("a company's first evaluation carries no fit reason, by the rules sweep too", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);

    expect(await sweepRules(db, t)).toBe(1);

    expect((await fitReasons(loman.id)).map((r) => r.fitReason)).toEqual([null]);
  });

  const reasons = async (companyId: string) =>
    Object.fromEntries((await fitReasons(companyId)).map((r) => [r.serviceId, r.fitReason]));

  test("a rules evaluation that makes a service pass marks it service_activated when it had no rule result, else rules_changed, and leaves an already passing one as it was", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const picky = await createService(service("picky", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id, t);
    const stack = await createService(service("stack", [MX_GOOGLE]));
    await db
      .update(services)
      .set({ llmThreshold: 25, rulesUpdatedAt: sql`now()` })
      .where(eq(services.id, picky));

    await evaluate(loman.id, new Date(t.getTime() + 60_000));

    expect(await reasons(loman.id)).toEqual({
      [mail]: null,
      [picky]: "rules_changed",
      [stack]: "service_activated",
    });
  });

  test("a later evaluation, by signals or by another service's rules, keeps a pending reason", async () => {
    const picky = await createService(service("picky", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id, t);
    const stack = await createService(service("stack", [MX_GOOGLE]));
    await db
      .update(services)
      .set({ llmThreshold: 25, rulesUpdatedAt: sql`now()` })
      .where(eq(services.id, picky));
    await evaluate(loman.id, new Date(t.getTime() + 60_000));

    await evaluate(loman.id, new Date(t.getTime() + 120_000));
    const other = await createService(service("other", [MX_GOOGLE]));
    await evaluate(loman.id, new Date(t.getTime() + 180_000));

    expect(await reasons(loman.id)).toEqual({
      [picky]: "rules_changed",
      [stack]: "service_activated",
      [other]: "service_activated",
    });
  });

  test("a service activated for an evaluated lead newly passing is service_activated", async () => {
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id, t);
    const mail = await createService(service("mail", [MX_GOOGLE]));

    await evaluate(loman.id, new Date(t.getTime() + 60_000));

    expect(await reasons(loman.id)).toEqual({ [mail]: "service_activated" });
  });

  test("a lowered threshold is rules_changed", async () => {
    const picky = await createService(service("picky", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id, t);
    await db
      .update(services)
      .set({ llmThreshold: 25, rulesUpdatedAt: sql`now()` })
      .where(eq(services.id, picky));

    await evaluate(loman.id, new Date(t.getTime() + 60_000));

    expect(await reasons(loman.id)).toEqual({ [picky]: "rules_changed" });
  });

  test("a company's first pass is first", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);

    await evaluate(loman.id, t);

    expect(await reasons(loman.id)).toEqual({ [mail]: null });
  });

  test("a rules edit and new signals before one pass read as rules_changed", async () => {
    const stack = await createService(service("stack", [TWO_TECHS], { llmThreshold: 20 }));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await evaluate(loman.id, t);
    await db
      .update(services)
      .set({ llmThreshold: 10, rulesUpdatedAt: sql`now()` })
      .where(eq(services.id, stack));
    await storeSignals(loman.id, [
      tech("http", "rails", "2026-12-01T09:00:00.000Z"),
      tech("http", "react", "2026-12-01T09:00:00.000Z"),
    ]);

    await evaluate(loman.id, new Date(t.getTime() + 60_000));

    expect(await reasons(loman.id)).toEqual({ [stack]: "rules_changed" });
  });

  test("a signals evaluation that makes a service pass, a failing service and a service with a current fit, stale or not, carry no fit reason", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const stale = await createService(service("stale", [MX_GOOGLE]));
    const picky = await createService(service("picky", [MX_GOOGLE], { llmThreshold: 50 }));
    const fresh = await createService(service("fresh", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await evaluate(loman.id, t);
    await fitFor(loman.id, stale);
    await fitFor(loman.id, fresh);
    await db
      .update(fits)
      .set({ staleAt: t })
      .where(and(eq(fits.companyId, loman.id), eq(fits.serviceId, stale)));

    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id, new Date(t.getTime() + 60_000));
    const afterSignals = await reasons(loman.id);
    await evaluate(loman.id, new Date(t.getTime() + 120_000));

    const none = { [mail]: null, [stale]: null, [picky]: null, [fresh]: null };
    expect(afterSignals).toEqual(none);
    expect(await reasons(loman.id)).toEqual(none);
  });
});

const TEAM_OVER_50 = STARTER_RULES["production-readiness"]?.rules ?? [];

function teamSize(count: number, extra: { min?: number; max?: number } = {}): Signal {
  return {
    step: "facts",
    type: "team_size",
    value: { count, ...extra, provider: "site", sources: ["https://loman.example/about"] },
    url: "https://loman.example/about",
    strength: "medium",
    observedAt: "2026-12-01T09:00:00.000Z",
  };
}

/** A company whose one source reports the given team size. */
async function companyWithSourceSize(size: number) {
  const loman = await createCompany("loman.example", "Loman Brothers");
  const [source] = await db
    .insert(sources)
    .values({
      kind: "yc",
      name: "yc",
      config: {},
      filters: {
        maxTeamSize: null,
        regionsInclude: [],
        regionsExclude: [],
        maxAgeDays: null,
        excludeStatuses: [],
      },
    })
    .returning({ id: sources.id });
  if (!source) throw new Error("source not created");
  await db.insert(companySources).values({
    companyId: loman.id,
    sourceId: source.id,
    facts: { teamSize: size },
    sourceUrl: "https://yc.example/loman",
  });
  return loman;
}

describe("fact signals", () => {
  test("a team_size signal over 50 disqualifies through the starter rule", async () => {
    const svc = await createService(service("starter", TEAM_OVER_50));
    const loman = await companyWithSourceSize(12);
    await storeSignals(loman.id, [teamSize(2000)]);

    await evaluate(loman.id);

    expect(await resultsOf(loman.id)).toEqual([{ serviceId: svc, score: 0, passed: false }]);
    const [result] = await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman.id));
    expect(result?.disqualified).toBe(true);
  });

  test("a published range 11-50 is not over 50 and 51-200 is", async () => {
    await createService(service("starter", TEAM_OVER_50));
    const small = await companyWithSourceSize(12);
    await storeSignals(small.id, [teamSize(50, { min: 11, max: 50 })]);
    const [big] = await db
      .insert(companies)
      .values({ domain: "big.example", name: "Big" })
      .returning();
    if (!big) throw new Error("company not created");
    await storeSignals(big.id, [teamSize(200, { min: 51, max: 200 })]);

    await evaluate(small.id);
    await evaluate(big.id);

    const disqualified = async (id: string) =>
      (await db.select().from(ruleResults).where(eq(ruleResults.companyId, id)))[0]?.disqualified;
    expect(await disqualified(small.id)).toBe(false);
    expect(await disqualified(big.id)).toBe(true);
  });

  test("flagging the team size falls back to the source column and re-evaluates", async () => {
    await createService(service("starter", TEAM_OVER_50));
    const loman = await companyWithSourceSize(12);
    await storeSignals(loman.id, [teamSize(2000)]);
    await evaluate(loman.id);
    const disqualified = async () =>
      (await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman.id)))[0]
        ?.disqualified;
    expect(await disqualified()).toBe(true);

    await setFlag(db, loman.id, signalKey(teamSize(2000)), true, t);

    expect(await disqualified()).toBe(false);
    expect((await evaluationInputs(db, loman.id)).facts.teamSize).toBe(12);
  });

  test("a flagged team size does not hide a different value found later", async () => {
    const loman = await companyWithSourceSize(12);
    await storeSignals(loman.id, [teamSize(2000)]);
    await setFlag(db, loman.id, signalKey(teamSize(2000)), true, t);
    await db.delete(signals).where(eq(signals.companyId, loman.id));

    await storeSignals(loman.id, [teamSize(40)]);

    expect((await evaluationInputs(db, loman.id)).facts.teamSize).toBe(40);
  });

  test("the same value found again stays flagged", async () => {
    const loman = await companyWithSourceSize(12);
    await storeSignals(loman.id, [teamSize(2000)]);
    await setFlag(db, loman.id, signalKey(teamSize(2000)), true, t);
    await db.delete(signals).where(eq(signals.companyId, loman.id));

    await storeSignals(loman.id, [teamSize(2000)]);

    expect((await evaluationInputs(db, loman.id)).facts.teamSize).toBe(12);
  });
});

describe("sweepRules", () => {
  test("sweep evaluates existing companies without a lead", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    const silent = await createCompany("silent.example", "Silent Co");
    await storeSignals(loman.id, [mx("Google")]);

    expect(await sweepRules(db, fromNow(1_000))).toBe(1);

    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 30, passed: true }]);
    expect(await leadOf(silent.id)).toBeUndefined();
    expect(await sweepRules(db, fromNow(1_000))).toBe(0);
  });

  test("reactivating a service evaluates it on the next sweep", async () => {
    const input = service("mail", [MX_GOOGLE]);
    const mail = await createService(input);
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id, fromNow(-60_000));

    await setServiceState(db, "mail", "inactive", await webActor(db), new Date());
    expect(await sweepRules(db, fromNow(-40_000))).toBe(1);
    expect(await resultsOf(loman.id)).toEqual([]);

    await setServiceState(db, "mail", "active", await webActor(db), new Date());
    expect(await sweepRules(db, fromNow(-20_000))).toBe(1);
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 30, passed: true }]);
  });

  test("the rules sweep settles an outstanding mark of a company it evaluates", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await db.transaction((tx) => requestReevaluation(tx, loman.id, t));

    expect(await sweepRules(db, fromNow(1_000))).toBe(1);

    const [mark] = await db
      .select({ requested: reevaluations.requested, done: reevaluations.done })
      .from(reevaluations)
      .where(eq(reevaluations.companyId, loman.id));
    expect(mark).toEqual({ requested: 1, done: 1 });
  });

  test("the rules sweep still marks fits due while only a held mark is outstanding", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id, fromNow(-60_000));
    await db.transaction((tx) => requestReevaluation(tx, loman.id, t, { holdFits: true }));
    await db.update(leads).set({ fitsCheckedAt: t }).where(eq(leads.companyId, loman.id));
    await db
      .update(services)
      .set({ rulesUpdatedAt: fromNow(-30_000) })
      .where(eq(services.id, mail));

    expect(await sweepRules(db, fromNow(1_000))).toBe(1);

    expect((await leadOf(loman.id))?.fitsCheckedAt).toBeNull();
  });

  test("a rule edit committed while an evaluation is open is picked up by the next sweep", async () => {
    const input = service("mail", [MX_GOOGLE]);
    await createService(input);
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);

    const actor = await webActor(db);
    const basedOn = await serviceStamp(db, "mail");
    await db.transaction(async (tx) => {
      await evaluateCompany(tx, loman.id, fromNow(60_000));
      await editService(
        db,
        "mail",
        { rules: [{ ...MX_GOOGLE, effect: { points: 5 } }] },
        basedOn,
        actor,
        new Date(),
      );
    });
    expect((await resultsOf(loman.id))[0]?.score).toBe(30);

    expect(await sweepRules(db, fromNow(120_000))).toBe(1);
    expect((await resultsOf(loman.id))[0]?.score).toBe(5);
  });
});

describe("evaluation failures in a pass", () => {
  test("a failing evaluation leaves the enrich landing stored and its mark outstanding; a pass after the backoff evaluates it", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await runDns("loman.example", [mx("Google")]);
    await db.execute(sql`
      CREATE FUNCTION fail_lead() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'lead write failed'; END $$
    `);
    await db.execute(sql`
      CREATE TRIGGER fail_lead BEFORE INSERT ON leads FOR EACH ROW EXECUTE FUNCTION fail_lead()
    `);
    try {
      expect(await reevaluateRound(db, t, { logger: silentLogger, issues: noIssues })).toEqual({
        passed: 0,
        failed: 1,
      });
    } finally {
      await db.execute(sql`DROP TRIGGER fail_lead ON leads`);
      await db.execute(sql`DROP FUNCTION fail_lead()`);
    }

    expect(await db.select().from(signals).where(eq(signals.companyId, loman.id))).toHaveLength(1);
    expect(await resultsOf(loman.id)).toEqual([]);

    expect(await drainReevaluations(db, new Date(t.getTime() + 1_000))).toBe(0);
    expect(await drainReevaluations(db, new Date(t.getTime() + 60_000))).toBe(1);
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 30, passed: true }]);
  });

  test("a failing pass of an evaluated company keeps its results until a later pass", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await runDns("loman.example", [mx("Outlook")]);
    await drainReevaluations(db, t);
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 0, passed: false }]);
    await runDns("loman.example", [mx("Google")]);
    await db.execute(sql`
      CREATE FUNCTION fail_result() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'rule result write failed'; END $$
    `);
    await db.execute(sql`
      CREATE TRIGGER fail_result BEFORE INSERT ON rule_results
      FOR EACH ROW EXECUTE FUNCTION fail_result()
    `);
    try {
      await drainReevaluations(db, t);
    } finally {
      await db.execute(sql`DROP TRIGGER fail_result ON rule_results`);
      await db.execute(sql`DROP FUNCTION fail_result()`);
    }
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 0, passed: false }]);

    await drainReevaluations(db, new Date(t.getTime() + 60_000));
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 30, passed: true }]);
  });
});

describe("seeded rules read titles and app hosts", () => {
  const observed = "2026-11-30T00:00:00Z";
  const NOW = new Date("2026-12-01T00:00:00Z");

  const evalSignal = (
    type: Signal["type"],
    value: unknown,
    step: EvalSignal["step"],
  ): EvalSignal => ({
    key: signalKey({ type, url: "https://acme.io", value } as never),
    type,
    step,
    strength: "medium",
    url: "https://acme.io",
    observedAt: observed,
    firstSeenAt: observed,
    value: value as never,
  });

  const matched = (slug: string, ruleId: string, signal: EvalSignal) =>
    evaluateRules(STARTER_RULES[slug]?.rules ?? [], 25, [signal], {}, {}, NOW).matches.some(
      (m) => m.ruleId === ruleId,
    );

  const post = (title: string, keywords: string[]) =>
    evalSignal("job_post", { board: "greenhouse", title, keywords }, "jobs");

  const host = (provider: string, name: string) =>
    evalSignal("hosting", { provider, host: name }, "dns");

  test("seeded role rules match titles, not boilerplate", () => {
    for (const title of ["Compliance Manager", "Data Protection Officer", "GRC Analyst"])
      expect(matched("data-sovereignty", "compliance-hiring", post(title, []))).toBe(true);
    expect(
      matched(
        "data-sovereignty",
        "compliance-hiring",
        post("Senior Accountant", ["ISO 27001", "compliance"]),
      ),
    ).toBe(false);
    expect(
      matched("data-sovereignty", "compliance-hiring", post("Registered Nurse", ["compliance"])),
    ).toBe(false);

    for (const title of [
      "Site Reliability Engineer",
      "SRE, Payments",
      "Platform Engineer",
      "DevOps Lead",
      "Staff Software Engineer, Platform",
      "Software Engineer - Platform",
      "DevSecOps Engineer",
      "Dev Ops Engineer",
      "Production Engineer",
      "Platform Engineering Manager",
    ])
      expect(matched("own-your-stack", "platform-hiring", post(title, []))).toBe(true);
    for (const title of ["Platform Product Manager", "Platform Partnerships Lead"])
      expect(matched("own-your-stack", "platform-hiring", post(title, []))).toBe(false);
    expect(
      matched(
        "own-your-stack",
        "platform-hiring",
        post("Senior Backend Engineer", ["Kubernetes", "Terraform"]),
      ),
    ).toBe(false);
    expect(
      matched("own-your-stack", "platform-hiring", post("Fraud and Misrepresentation Analyst", [])),
    ).toBe(false);
  });

  test("seeded hosting rules read app hosts only", () => {
    const rules = [
      ["production-readiness", "launch-platform"],
      ["own-your-stack", "managed-hosting"],
    ] as const;
    for (const [slug, id] of rules) {
      expect(matched(slug, id, host("Vercel", "app.acme.io"))).toBe(true);
      expect(matched(slug, id, host("Vercel", "dashboard.acme.io"))).toBe(true);
      expect(matched(slug, id, host("Netlify", "acme.io"))).toBe(false);
      expect(matched(slug, id, host("Netlify", "www.acme.io"))).toBe(false);
      expect(matched(slug, id, host("Vercel", "apps.acme.io"))).toBe(false);
      expect(matched(slug, id, host("Vercel", "console.dev"))).toBe(false);
    }
  });
});

describe("trait fields", () => {
  const LLM_UNKNOWN: Rule = {
    id: "llm-unknown",
    label: "LLM use unknown",
    kind: "fact",
    expr: 'company.usesLlmApis == "unknown"',
    effect: { points: 10 },
  };
  const LLM_YES: Rule = { ...LLM_UNKNOWN, id: "llm-yes", expr: 'company.usesLlmApis == "yes"' };
  const usesLlm: Signal = {
    step: "research",
    type: "trait",
    value: { trait: "usesLlmApis", answer: "yes", sources: ["https://loman.example/ai"] },
    url: "https://loman.example/ai",
    strength: "medium",
    observedAt: "2026-12-01T09:00:00.000Z",
  };

  async function missesOf(companyId: string) {
    const [row] = await db.select().from(ruleResults).where(eq(ruleResults.companyId, companyId));
    return row?.misses.map((m) => [m.ruleId, m.reason]) ?? [];
  }

  test("a flagged trait reads unknown", async () => {
    const serviceId = await createService(service("llm", [LLM_UNKNOWN]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await db.insert(companyResearch).values({
      companyId: loman.id,
      status: "done",
      provider: "openai",
      model: "deepseek-flash",
      brief: "## Company\nLoman.",
      createdAt: t,
      finishedAt: t,
    });
    await storeSignals(loman.id, [usesLlm]);
    await evaluate(loman.id);
    expect(await resultsOf(loman.id)).toEqual([{ serviceId, score: 0, passed: false }]);

    await setFlag(db, loman.id, signalKey(usesLlm), true, t);

    expect((await evaluationInputs(db, loman.id)).facts.usesLlmApis).toBe("unknown");
    expect(await resultsOf(loman.id)).toEqual([{ serviceId, score: 10, passed: false }]);
  });

  test("a trait rule miss before any brief is unresearched", async () => {
    await createService(service("llm", [LLM_YES]));
    const loman = await createCompany("loman.example", "Loman Brothers");

    await evaluate(loman.id);

    expect(await missesOf(loman.id)).toEqual([["llm-yes", { kind: "unresearched" }]]);
  });
});
