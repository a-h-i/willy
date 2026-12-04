import { beforeEach, describe, expect, test } from "bun:test";
import {
  type FitSnapshot,
  RankingWeightsSchema,
  type Rule,
  type Signal,
  signalKey,
} from "@willy/shared";
import { desc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, fits, ruleResults, services, signalFirstSeen, signals } from "../src/db/schema";
import { setFlag } from "../src/leads/actions";
import { assessCompany } from "../src/leads/assess";
import type { FitRow, RuleResult } from "../src/leads/rank";
import {
  citationState,
  citedSignalKeys,
  type FitState,
  fitState,
  freshness,
  rankLead,
  willyVerdict,
} from "../src/leads/rank";
import { refreshLead } from "../src/leads/refresh";
import { evaluateCompany } from "../src/rules/evaluate";
import { ACTIVATED, insertFit, resetDb, testDb } from "./helpers";

const now = new Date("2026-12-01T10:00:00Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);
const weights = RankingWeightsSchema.parse({});
const ACTIVE = { active: true, priorityWeight: 1 };
const SNAPSHOT: FitSnapshot = {
  version: 1,
  trigger: "first",
  jobId: null,
  service: {
    slug: "mail",
    name: "Mail",
    pitch: "",
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 1,
    active: true,
    rules: [],
    llmThreshold: 25,
  },
  dossier: null,
  ruleResult: null,
  llm: { provider: "ollama", model: "qwen3:32b", fragments: [] },
  lane: "local_llm",
  promptVersion: "qualify-v1",
  promptHash: "0000000000000000",
  workerBuild: "0.1.0",
  apiBuild: "0.1.0",
  flagged: [],
};

function fit(serviceId: string, over: Partial<FitRow> = {}, keys: string[] = []): FitRow {
  return {
    id: crypto.randomUUID(),
    companyId: "c1",
    serviceId,
    score: 80,
    rationale: [{ text: "Uses Google mail", citationKeys: keys }],
    disqualifiers: [],
    citations: [],
    ruleScore: 30,
    provider: "ollama",
    model: "qwen3:32b",
    fragments: [],
    promptVersion: "qualify-v1",
    createdAt: now,
    supersededAt: null,
    staleAt: null,
    ratings: null,
    seq: 1,
    mergeSeq: null,
    snapshot: SNAPSHOT,
    ...over,
  };
}

function result(serviceId: string, over: Partial<RuleResult> = {}): RuleResult {
  return {
    companyId: "c1",
    serviceId,
    score: 30,
    passed: true,
    disqualified: false,
    matches: [],
    misses: [],
    rulesUpdatedAt: now,
    evaluatedAt: now,
    fitReason: null,
    ...over,
  };
}

function state(serviceId: string, over: Partial<FitState> = {}): FitState {
  return {
    serviceId,
    score: 80,
    ruleScore: 30,
    adjustedScore: 80,
    citationsHeld: 0,
    citationsTotal: 0,
    rulesPass: true,
    llmDisqualified: false,
    ranks: true,
    createdAt: now,
    ratings: null,
    ...over,
  };
}

const rankMatch = (label: string, rank: number) => ({
  ruleId: label,
  label,
  points: null,
  disqualify: false,
  rank,
  signalKeys: [],
  checked: [],
});

const svc = (id: string, priorityWeight = 1) => ({ id, slug: id, priorityWeight });

describe("freshness", () => {
  test("is 1 at 30 days, 0.75 at 105, 0.5 at 180 and beyond", () => {
    expect(freshness(daysAgo(30), now)).toBe(1);
    expect(freshness(daysAgo(105), now)).toBeCloseTo(0.75);
    expect(freshness(daysAgo(180), now)).toBe(0.5);
    expect(freshness(daysAgo(400), now)).toBe(0.5);
    expect(freshness(null, now)).toBe(0.5);
  });
});

describe("fitState", () => {
  test("flagging one of three citations scales the fit to two thirds", () => {
    const f = fit("s1", { score: 72 }, ["tech:a", "tech:b", "tech:c"]);
    const s = fitState(f, result("s1"), ACTIVE, new Set(["tech:a"]));
    expect(s.citationsHeld).toBe(2);
    expect(s.citationsTotal).toBe(3);
    expect(s.adjustedScore).toBe(48);
  });

  test("a fit without citations ignores flags", () => {
    const s = fitState(fit("s1", { score: 72 }), result("s1"), ACTIVE, new Set(["tech:a"]));
    expect(s.adjustedScore).toBe(72);
    expect(s.citationsTotal).toBe(0);
  });

  test("pages always hold: two signals, one flagged, and one page give 60 × 2 of 3 = 40", () => {
    const f = fit("s1", { score: 60 }, ["tech:a", "page:https://x.example/about", "tech:b"]);
    const s = fitState(f, result("s1"), ACTIVE, new Set(["tech:a"]));
    expect(s.citationsHeld).toBe(2);
    expect(s.citationsTotal).toBe(3);
    expect(s.adjustedScore).toBe(40);
  });

  test("a citation cited twice counts once", () => {
    const page = "page:https://x.example/about";
    const f = fit("s1", {
      rationale: [
        { text: "Uses Google mail", citationKeys: ["tech:a", page] },
        { text: "Says so", citationKeys: ["tech:a", page] },
      ],
    });
    expect(fitState(f, result("s1"), ACTIVE, new Set()).citationsTotal).toBe(2);
  });

  test("flagging a signal cited only by a rating lowers the adjusted score", () => {
    const f = fit(
      "s1",
      {
        score: 42,
        ratings: [
          { target: "Kubernetes", evidence: "strong", citationKeys: ["tech:a"] },
          { target: "Hiring", evidence: "partial", citationKeys: ["tech:b"] },
        ],
      },
      ["tech:a"],
    );
    const s = fitState(f, result("s1"), ACTIVE, new Set(["tech:b"]));
    expect([s.citationsHeld, s.citationsTotal, s.adjustedScore]).toEqual([1, 2, 21]);
  });

  test("a cited LLM disqualifier stops the fit ranking", () => {
    const f = fit("s1", {
      disqualifiers: [{ text: "Already outsourced", citationKeys: ["tech:a"] }],
    });
    const s = fitState(f, result("s1"), ACTIVE, new Set());
    expect(s.llmDisqualified).toBe(true);
    expect(s.ranks).toBe(false);
  });

  test("an uncited LLM disqualifier does not disqualify", () => {
    const f = fit("s1", { disqualifiers: [{ text: "Seems large", citationKeys: [] }] });
    const s = fitState(f, result("s1"), ACTIVE, new Set());
    expect(s.llmDisqualified).toBe(false);
    expect(s.ranks).toBe(true);
  });

  test("a disqualifier citing only a page does not disqualify (deferred)", () => {
    const f = fit("s1", {
      disqualifiers: [{ text: "Page says so", citationKeys: ["page:https://x.example/about"] }],
    });
    const s = fitState(f, result("s1"), ACTIVE, new Set());
    expect(s.llmDisqualified).toBe(false);
    expect(s.ranks).toBe(true);
  });

  test("a fit whose rules no longer pass does not rank", () => {
    const s = fitState(fit("s1"), result("s1", { passed: false }), ACTIVE, new Set());
    expect(s.rulesPass).toBe(false);
    expect(s.ranks).toBe(false);
    expect(fitState(fit("s1"), undefined, ACTIVE, new Set()).rulesPass).toBe(false);
  });

  test("an inactive service's fit does not rank", () => {
    const s = fitState(fit("s1"), result("s1"), { active: false, priorityWeight: 1 }, new Set());
    expect(s.ranks).toBe(false);
  });
});

describe("web citations", () => {
  const WEB = "web:ab";
  const TRAIT = "trait:usesLlmApis:yes";

  test("a disqualifier citing only web sources hides the lead", () => {
    const f = fit("s1", {
      disqualifiers: [{ text: "Already has a security team", citationKeys: [WEB] }],
    });
    const s = fitState(f, result("s1"), ACTIVE, new Set());
    expect(s.llmDisqualified).toBe(true);
    expect(s.ranks).toBe(false);
  });

  test("web citations are not signal keys", () => {
    expect(citedSignalKeys(fit("s1", {}, [WEB, TRAIT]))).toEqual([TRAIT]);
  });

  test("web citations always hold", () => {
    const f = fit("s1", { score: 80 }, [WEB, TRAIT]);
    const held = { adjustedScore: 40, citationsHeld: 1, citationsTotal: 2 };
    expect(citationState(f, new Set([TRAIT]))).toEqual(held);
    expect(citationState(f, new Set([TRAIT, WEB]))).toEqual(held);
  });
});

describe("citationState", () => {
  test("a flagged key the fit does not cite changes nothing", () => {
    const f = fit("s1", { score: 72 }, ["tech:a", "tech:b"]);
    expect(citationState(f, new Set(["tech:rule-only"]))).toEqual({
      adjustedScore: 72,
      citationsHeld: 2,
      citationsTotal: 2,
    });
  });

  test("a flagged cited key lowers the adjusted score", () => {
    const f = fit("s1", { score: 72 }, ["tech:a", "tech:b"]);
    expect(citationState(f, new Set(["tech:a"]))).toEqual({
      adjustedScore: 36,
      citationsHeld: 1,
      citationsTotal: 2,
    });
  });
});

describe("rankLead", () => {
  const base = {
    sources: [],
    facts: {},
    newestEvidence: () => null,
    matches: () => [],
    weights,
    now,
  };

  const fresh = { newestEvidence: () => ({ at: now, label: "post" }) };

  test("a matched rank rule lowers the score and is listed in the breakdown", () => {
    const out = rankLead({
      ...base,
      fits: [state("s1", { adjustedScore: 80 })],
      services: [svc("s1")],
      matches: () => [rankMatch("Big team", 0.5), rankMatch("Far away", 0.8)],
      ...fresh,
    });
    expect(out.score).toBe(32);
    const rules = out.breakdown.filter((f) => f.name === "rule");
    expect(rules.map((f) => [f.value, f.reason])).toEqual([
      [0.5, "Big team"],
      [0.8, "Far away"],
    ]);
  });

  test("a rank rule of a service that is not the best has no effect", () => {
    const out = rankLead({
      ...base,
      fits: [state("a", { adjustedScore: 90 }), state("b", { adjustedScore: 60 })],
      services: [svc("a"), svc("b")],
      matches: (id) => (id === "b" ? [rankMatch("Big team", 0.5)] : []),
      ...fresh,
    });
    expect(out.topServiceId).toBe("a");
    expect(out.score).toBe(90);
    expect(out.breakdown.some((f) => f.name === "rule")).toBe(false);
  });

  test("a rank rule does not change which service is best", () => {
    const out = rankLead({
      ...base,
      fits: [state("a", { adjustedScore: 90 }), state("b", { adjustedScore: 60 })],
      services: [svc("a"), svc("b")],
      matches: (id) => (id === "a" ? [rankMatch("Big team", 0.1)] : []),
      ...fresh,
    });
    expect(out.topServiceId).toBe("a");
    expect(out.score).toBe(9);
  });

  test("score is the product of the factors and the breakdown lists each", () => {
    const out = rankLead({
      ...base,
      fits: [state("s1", { score: 80, adjustedScore: 80 })],
      services: [svc("s1", 0.8)],
      sources: [
        { name: "Hacker News", weight: 0.5 },
        { name: "YC directory", weight: 1 },
      ],
      facts: { region: "us_canada", teamSize: 20 },
      newestEvidence: () => ({ at: daysAgo(10), label: "job post 'Platform Engineer'" }),
    });
    expect(out.score).toBe(51.2);
    expect(out.topServiceId).toBe("s1");
    expect(out.breakdown.map((f) => [f.name, f.value])).toEqual([
      ["fit", 80],
      ["priority", 0.8],
      ["source", 1],
      ["freshness", 1],
      ["region", 0.8],
      ["team_size", 1],
    ]);
    expect(out.breakdown.find((f) => f.name === "freshness")?.reason).toBe(
      "job post 'Platform Engineer' first seen 10 days ago",
    );
    expect(out.breakdown.find((f) => f.name === "source")?.reason).toBe("YC directory 1.0");
    expect(out.breakdown.find((f) => f.name === "region")?.reason).toBe("us_canada");
    expect(out.breakdown.find((f) => f.name === "team_size")?.reason).toBe("11-50");
  });

  test("the source factor names the highest weight without rounding it and breaks ties by name", () => {
    const out = rankLead({
      ...base,
      fits: [state("s1")],
      services: [svc("s1")],
      sources: [
        { name: "Zed list", weight: 0.75 },
        { name: "Alpha list", weight: 0.75 },
      ],
    });
    expect(out.breakdown.find((f) => f.name === "source")?.reason).toBe("Alpha list 0.75");
  });

  test("the fit factor says how many citations hold", () => {
    const out = rankLead({
      ...base,
      fits: [state("s1", { score: 72, adjustedScore: 48, citationsHeld: 2, citationsTotal: 3 })],
      services: [svc("s1")],
    });
    expect(out.breakdown[0]?.reason).toBe("72 × 2 of 3 citations hold");
  });

  test('a fit citing only pages is cited: its adjusted score is its score and the reason reads "60 × 1 of 1 citations hold"', () => {
    const f = fit("s1", { score: 60 }, ["page:https://loman.example/about"]);
    const s = fitState(f, result("s1"), ACTIVE, new Set());
    expect(s.adjustedScore).toBe(60);
    const out = rankLead({ ...base, fits: [s], services: [svc("s1")] });
    expect(out.breakdown[0]?.reason).toBe("60 × 1 of 1 citations hold");
  });

  test('the fit reason carries the counts: "42 × 2 of 2 citations hold · 1 strong, 1 partial of 4 targets"', () => {
    const f = fit("s1", {
      score: 42,
      ratings: [
        { target: "Kubernetes", evidence: "strong", citationKeys: ["tech:a"] },
        { target: "AWS", evidence: "partial", citationKeys: ["page:https://x.example/about"] },
        { target: "SOC 2", evidence: "none", citationKeys: [] },
        { target: "Hiring", evidence: "none", citationKeys: [] },
      ],
    });
    const s = fitState(f, result("s1"), ACTIVE, new Set());
    const out = rankLead({ ...base, fits: [s], services: [svc("s1")] });
    expect(out.breakdown[0]?.reason).toBe(
      "42 × 2 of 2 citations hold · 1 strong, 1 partial of 4 targets",
    );
  });

  test('a fit without citations reads "60, no citations"', () => {
    const s = fitState(fit("s1", { score: 60 }), result("s1"), ACTIVE, new Set());
    const out = rankLead({ ...base, fits: [s], services: [svc("s1")] });
    expect(out.breakdown[0]?.reason).toBe("60, no citations");
  });

  test("another service's fit ranks when one is disqualified", () => {
    const out = rankLead({
      ...base,
      fits: [
        state("s1", { adjustedScore: 90, ranks: false, llmDisqualified: true }),
        state("s2", { adjustedScore: 60 }),
      ],
      services: [svc("s1"), svc("s2")],
    });
    expect(out.topServiceId).toBe("s2");
  });

  test("no ranking fit gives no score and an empty breakdown", () => {
    const out = rankLead({
      ...base,
      fits: [state("s1", { ranks: false })],
      services: [svc("s1")],
    });
    expect(out).toEqual({ score: null, topServiceId: null, breakdown: [] });
  });

  test("equal weighted scores pick the higher rule score, then the newer fit, then the slug", () => {
    const services = [svc("a"), svc("b")];
    const pick = (a: Partial<FitState>, b: Partial<FitState>) =>
      rankLead({ ...base, fits: [state("a", a), state("b", b)], services }).topServiceId;
    expect(pick({ ruleScore: 10 }, { ruleScore: 40 })).toBe("b");
    expect(pick({ createdAt: daysAgo(1) }, {})).toBe("b");
    expect(pick({}, {})).toBe("a");
  });
});

describe("willyVerdict", () => {
  const cutoff = 50;
  const ok = (id: string) => result(id);
  const failing = (id: string) => result(id, { passed: false });

  test("no passing service is new with no_service_passes", () => {
    expect(willyVerdict([failing("s1")], [], cutoff)).toEqual({
      status: "new",
      reason: "no_service_passes",
    });
  });

  test("a passing service without a fit is new without a verdict", () => {
    expect(willyVerdict([ok("s1")], [], cutoff)).toEqual({ status: "new", reason: null });
  });

  test("a lead without rule results is new without a verdict", () => {
    expect(willyVerdict([], [], cutoff)).toEqual({ status: "new", reason: null });
  });

  test("a fit at the cutoff is ready", () => {
    expect(willyVerdict([ok("s1")], [state("s1", { adjustedScore: 60 })], cutoff).status).toBe(
      "ready",
    );
  });

  test("fits below the cutoff are new with below_cutoff", () => {
    expect(willyVerdict([ok("s1")], [state("s1", { adjustedScore: 40 })], cutoff)).toEqual({
      status: "new",
      reason: "below_cutoff",
    });
  });

  test("a passing service still waiting for its fit keeps the lead new without a verdict", () => {
    const fits = [state("s1", { adjustedScore: 40 })];
    expect(willyVerdict([ok("s1"), ok("s2")], fits, cutoff)).toEqual({
      status: "new",
      reason: null,
    });
  });

  test("only fits that are cited-disqualified give llm_disqualified", () => {
    const dq = state("s1", { adjustedScore: 90, llmDisqualified: true, ranks: false });
    expect(willyVerdict([ok("s1")], [dq], cutoff)).toEqual({
      status: "new",
      reason: "llm_disqualified",
    });
    const low = state("s2", { adjustedScore: 10 });
    expect(willyVerdict([ok("s1"), ok("s2")], [dq, low], cutoff).reason).toBe("below_cutoff");
  });
});

describe("the lead score reads the latest snapshot's flags", () => {
  let db: Db;
  const MX: Signal = {
    step: "dns",
    type: "mx_provider",
    value: { provider: "Google" },
    url: "https://loman.example",
    strength: "medium",
    observedAt: now.toISOString(),
  };
  const TECH: Signal = {
    step: "http",
    type: "tech",
    value: { name: "Rails" },
    url: "https://loman.example",
    strength: "weak",
    observedAt: now.toISOString(),
  };
  const KEYS = [signalKey(MX), signalKey(TECH)];

  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
  });

  async function setup(extraRules: Rule[] = []) {
    const [service] = await db
      .insert(services)
      .values({
        slug: "web",
        name: "Web",
        pitch: "p",
        ...ACTIVATED,
        rules: [
          {
            id: "mx",
            label: "Google mail",
            kind: "signal",
            filter: 's.type == "mx_provider"',
            test: { op: "exists" },
            effect: { points: 30 },
          },
          ...extraRules,
        ],
        llmThreshold: 0,
      })
      .returning();
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    if (!service || !company) throw new Error("fixture not created");
    await db.insert(signals).values(
      [MX, TECH].map((s) => ({
        companyId: company.id,
        step: s.step,
        type: s.type,
        value: s.value,
        url: s.url,
        strength: s.strength,
        observedAt: now,
        key: signalKey(s),
      })),
    );
    await db
      .insert(signalFirstSeen)
      .values(KEYS.map((key) => ({ companyId: company.id, key, firstSeenAt: now })));
    await db.transaction((tx) => evaluateCompany(tx, company.id, now));
    await insertFit(db, {
      companyId: company.id,
      serviceId: service.id,
      score: 80,
      rationale: [{ text: "Stack fits", citationKeys: KEYS }],
      createdAt: now,
    });
    await db.transaction((tx) => refreshLead(tx, company.id, now));
    return company.id;
  }

  async function expectScoreFromLatestSnapshot(companyId: string) {
    const [latest] = await db
      .select()
      .from(fits)
      .where(eq(fits.companyId, companyId))
      .orderBy(desc(fits.seq))
      .limit(1);
    if (!latest) throw new Error("no fit");
    const expected = citationState(latest, new Set(latest.snapshot.flagged)).adjustedScore;
    const lead = await assessCompany(db, companyId, now);
    expect(lead?.breakdown.find((f) => f.name === "fit")?.value).toBe(expected);
    expect(lead?.score).toBe(Math.round(expected * 10) / 10);
    return expected;
  }

  test("the lead's score equals the score computed from the latest snapshot's flags", async () => {
    const companyId = await setup();
    expect(await expectScoreFromLatestSnapshot(companyId)).toBe(80);
    await setFlag(db, companyId, KEYS[1] as string, true, now);
    expect(await expectScoreFromLatestSnapshot(companyId)).toBe(40);
    await setFlag(db, companyId, KEYS[1] as string, false, now);
    expect(await expectScoreFromLatestSnapshot(companyId)).toBe(80);
  });

  const BIG: Rule = {
    id: "tech",
    label: "Rails shop",
    kind: "signal",
    filter: 's.type == "tech"',
    test: { op: "exists" },
    effect: { rank: 0.5 },
  };

  test("a matching rank rule lowers the lead's score and nothing else", async () => {
    const plain = await assessCompany(db, await setup(), now);
    await resetDb(db);
    const companyId = await setup([BIG]);
    const lead = await assessCompany(db, companyId, now);
    expect(plain?.score).toBe(80);
    expect(lead?.score).toBe(40);
    expect(lead?.breakdown.find((f) => f.name === "rule")).toMatchObject({
      value: 0.5,
      reason: "Rails shop",
    });
    expect(lead?.breakdown.find((f) => f.name === "fit")?.value).toBe(80);
    expect(lead?.verdict).toEqual(plain?.verdict);
    const [stored] = await db
      .select()
      .from(ruleResults)
      .where(eq(ruleResults.companyId, companyId));
    expect(stored).toMatchObject({ score: 30, passed: true, disqualified: false });
    expect(stored?.matches.find((m) => m.ruleId === "tech")).toMatchObject({
      points: null,
      rank: 0.5,
    });
  });
});
