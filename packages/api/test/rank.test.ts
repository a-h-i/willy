import { describe, expect, test } from "bun:test";
import { RankingWeightsSchema } from "@willy/shared";
import type { FitRow, RuleResult } from "../src/leads/rank";
import { type FitState, fitState, freshness, leadStatus, rankLead } from "../src/leads/rank";

const now = new Date("2026-12-01T10:00:00Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);
const weights = RankingWeightsSchema.parse({});
const ACTIVE = { active: true, priorityWeight: 1 };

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
    rulesUpdatedAt: now,
    evaluatedAt: now,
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
    pageCitations: 0,
    rulesPass: true,
    llmDisqualified: false,
    ranks: true,
    createdAt: now,
    ...over,
  };
}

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

  test("page citations are left out of the citation count", () => {
    const f = fit("s1", {}, ["tech:a", "page:https://x.example/about", "tech:a"]);
    expect(fitState(f, result("s1"), ACTIVE, new Set()).citationsTotal).toBe(1);
  });

  test("a cited LLM disqualifier stops the fit ranking", () => {
    const f = fit("s1", {
      disqualifiers: [{ text: "Already outsourced", citationKeys: ["tech:a"] }],
    });
    const s = fitState(f, result("s1"), ACTIVE, new Set());
    expect(s.llmDisqualified).toBe(true);
    expect(s.ranks).toBe(false);
  });

  test("an uncited LLM disqualifier, or one citing only pages, does not disqualify", () => {
    const f = fit("s1", {
      disqualifiers: [
        { text: "Seems large", citationKeys: [] },
        { text: "Page says so", citationKeys: ["page:https://x.example/about"] },
      ],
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

describe("rankLead", () => {
  const base = {
    sources: [],
    facts: {},
    newestEvidence: () => null,
    weights,
    now,
  };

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

  test('a fit citing only pages reads "cites pages only"', () => {
    const f = fit("s1", { score: 60 }, ["page:https://loman.example/about"]);
    const s = fitState(f, result("s1"), ACTIVE, new Set());
    expect(s.pageCitations).toBe(1);
    const out = rankLead({ ...base, fits: [s], services: [svc("s1")] });
    expect(out.breakdown[0]?.reason).toBe("60, cites pages only");
    const uncited = rankLead({
      ...base,
      fits: [state("s1", { score: 60 })],
      services: [svc("s1")],
    });
    expect(uncited.breakdown[0]?.reason).toBe("60, no citations");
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

describe("leadStatus", () => {
  const cutoff = 50;
  const ok = (id: string) => result(id);
  const failing = (id: string) => result(id, { passed: false });

  test("no passing service is not a fit", () => {
    expect(leadStatus(null, [failing("s1")], [], cutoff)).toEqual({
      status: "not_a_fit",
      reason: "no_service_passes",
    });
  });

  test("a passing service without a fit is new", () => {
    expect(leadStatus(null, [ok("s1")], [], cutoff)).toEqual({ status: "new", reason: null });
  });

  test("a lead without rule results is new", () => {
    expect(leadStatus(null, [], [], cutoff)).toEqual({ status: "new", reason: null });
  });

  test("a fit at the cutoff qualifies", () => {
    expect(leadStatus(null, [ok("s1")], [state("s1", { adjustedScore: 60 })], cutoff).status).toBe(
      "qualified",
    );
  });

  test("fits below the cutoff are not a fit", () => {
    expect(leadStatus(null, [ok("s1")], [state("s1", { adjustedScore: 40 })], cutoff)).toEqual({
      status: "not_a_fit",
      reason: "below_cutoff",
    });
  });

  test("a passing service still waiting for its fit keeps the lead new", () => {
    const fits = [state("s1", { adjustedScore: 40 })];
    expect(leadStatus(null, [ok("s1"), ok("s2")], fits, cutoff).status).toBe("new");
  });

  test("only fits that are cited-disqualified give llm_disqualified", () => {
    const dq = state("s1", { adjustedScore: 90, llmDisqualified: true, ranks: false });
    expect(leadStatus(null, [ok("s1")], [dq], cutoff)).toEqual({
      status: "not_a_fit",
      reason: "llm_disqualified",
    });
    const low = state("s2", { adjustedScore: 10 });
    expect(leadStatus(null, [ok("s1"), ok("s2")], [dq, low], cutoff).reason).toBe("below_cutoff");
  });

  test("a manual status wins over qualified", () => {
    expect(
      leadStatus("do_not_contact", [ok("s1")], [state("s1", { adjustedScore: 90 })], cutoff),
    ).toEqual({ status: "do_not_contact", reason: "manual" });
  });
});
