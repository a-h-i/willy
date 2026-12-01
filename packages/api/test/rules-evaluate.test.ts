import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { JOBS, type Rule, type Service, type Signal, signalKey } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  leads,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
} from "../src/db/schema";
import { appliers } from "../src/jobs/appliers";
import { claim, complete, enqueue } from "../src/jobs/queue";
import { evaluateCompany, evaluationInputs } from "../src/rules/evaluate";
import { sweepRules } from "../src/rules/sweep";
import { updateService } from "../src/services/repo";
import { createWorkerToken } from "../src/workers/tokens";
import { resetDb, testDb } from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00Z");
const quiet = { error: () => {} };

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
  const [row] = await db.insert(services).values(input).returning({ id: services.id });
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

async function runDns(domain: string, result: Signal[]) {
  const { id } = await enqueue(db, "enrich_dns", { domain }, { now: t });
  const claimed = await claim(db, workerId, [...JOBS.enrich_dns.requires], 10, 60, { now: t });
  const job = claimed.find((j) => j.id === id);
  if (!job) throw new Error("dns job not claimed");
  expect(
    await complete(db, job.id, job.leaseToken, { signals: result }, appliers.enrich_dns, {
      now: t,
    }),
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
  test("enrich applier writes rule results for every active service", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const empty = await createService(service("empty", []));
    const loman = await createCompany("loman.example", "Loman Brothers");

    await runDns("loman.example", [mx("Google")]);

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

  test("evaluation leaves a manual status untouched", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    const decidedAt = new Date("2026-11-30T08:00:00Z");
    await db.insert(leads).values({
      companyId: loman.id,
      manualStatus: "not_a_fit",
      manualReason: "attention must be paid elsewhere",
      manualStatusAt: decidedAt,
    });

    await evaluate(loman.id);

    expect(await leadOf(loman.id)).toMatchObject({
      manualStatus: "not_a_fit",
      manualReason: "attention must be paid elsewhere",
      manualStatusAt: decidedAt,
      rulesEvaluatedAt: t,
    });
  });
});

describe("sweepRules", () => {
  test("sweep evaluates existing companies without a lead", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    const silent = await createCompany("silent.example", "Silent Co");
    await storeSignals(loman.id, [mx("Google")]);

    expect(await sweepRules(db, fromNow(1_000), quiet)).toBe(1);

    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 30, passed: true }]);
    expect(await leadOf(silent.id)).toBeUndefined();
    expect(await sweepRules(db, fromNow(1_000), quiet)).toBe(0);
  });

  test("reactivating a service evaluates it on the next sweep", async () => {
    const input = service("mail", [MX_GOOGLE]);
    const mail = await createService(input);
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);
    await evaluate(loman.id, fromNow(-60_000));

    await updateService(db, "mail", { ...input, active: false });
    expect(await sweepRules(db, fromNow(-40_000), quiet)).toBe(1);
    expect(await resultsOf(loman.id)).toEqual([]);

    await updateService(db, "mail", input);
    expect(await sweepRules(db, fromNow(-20_000), quiet)).toBe(1);
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 30, passed: true }]);
  });

  test("a rule edit committed while an evaluation is open is picked up by the next sweep", async () => {
    const input = service("mail", [MX_GOOGLE]);
    await createService(input);
    const loman = await createCompany("loman.example", "Loman Brothers");
    await storeSignals(loman.id, [mx("Google")]);

    await db.transaction(async (tx) => {
      await evaluateCompany(tx, loman.id, fromNow(60_000));
      await updateService(db, "mail", {
        ...input,
        rules: [{ ...MX_GOOGLE, effect: { points: 5 } }],
      });
    });
    expect((await resultsOf(loman.id))[0]?.score).toBe(30);

    expect(await sweepRules(db, fromNow(120_000), quiet)).toBe(1);
    expect((await resultsOf(loman.id))[0]?.score).toBe(5);
  });
});

describe("evaluation failures in an applier", () => {
  test("a failing evaluation leaves the enrich job done and the rules to the sweep", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await db.execute(sql`
      CREATE FUNCTION fail_lead() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'lead write failed'; END $$
    `);
    await db.execute(sql`
      CREATE TRIGGER fail_lead BEFORE INSERT ON leads FOR EACH ROW EXECUTE FUNCTION fail_lead()
    `);
    const logged: unknown[][] = [];
    const errors = spyOn(console, "error").mockImplementation((...args) => logged.push(args));
    try {
      await runDns("loman.example", [mx("Google")]);
    } finally {
      errors.mockRestore();
      await db.execute(sql`DROP TRIGGER fail_lead ON leads`);
      await db.execute(sql`DROP FUNCTION fail_lead()`);
    }

    expect(logged).toHaveLength(1);
    expect(String(logged[0]?.[0])).toContain("loman.example");
    expect(await db.select().from(signals).where(eq(signals.companyId, loman.id))).toHaveLength(1);
    expect(await resultsOf(loman.id)).toEqual([]);

    expect(await sweepRules(db, fromNow(1_000), quiet)).toBe(1);
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 30, passed: true }]);
  });

  test("a failing re-evaluation of an evaluated company is redone by the sweep", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await createCompany("loman.example", "Loman Brothers");
    await runDns("loman.example", [mx("Outlook")]);
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 0, passed: false }]);
    await db.execute(sql`
      CREATE FUNCTION fail_result() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'rule result write failed'; END $$
    `);
    await db.execute(sql`
      CREATE TRIGGER fail_result BEFORE INSERT ON rule_results
      FOR EACH ROW EXECUTE FUNCTION fail_result()
    `);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await runDns("loman.example", [mx("Google")]);
    } finally {
      errors.mockRestore();
      await db.execute(sql`DROP TRIGGER fail_result ON rule_results`);
      await db.execute(sql`DROP FUNCTION fail_result()`);
    }
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 0, passed: false }]);

    expect(await sweepRules(db, fromNow(1_000), quiet)).toBe(1);
    expect(await resultsOf(loman.id)).toEqual([{ serviceId: mail, score: 30, passed: true }]);
  });
});
