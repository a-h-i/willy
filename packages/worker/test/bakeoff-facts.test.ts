import { describe, expect, test } from "bun:test";
import { DEFAULT_LLM_OPTIONS, type ExtractModel, type Finding } from "@willy/shared";
import {
  type FactsAnswer,
  type FactsCase,
  runTier,
  scoreTier,
  type TierResult,
  type TierRun,
} from "../src/bakeoff/facts";
import type { GenerateRequest, LlmProvider } from "../src/llm/provider";

const signal = new AbortController().signal;
const model: ExtractModel = { provider: "ollama", model: "qwen3:8b", options: DEFAULT_LLM_OPTIONS };

const text = "Loman & Sons Ltd was founded in 1949 in Brooklyn. We are 40 salesmen.";
const factsCase: FactsCase = {
  domain: "loman.example",
  name: "Loman & Sons",
  siteDocuments: [],
  orgData: [],
  searchDocuments: [{ ref: "d1", url: "https://news.example/loman", text }],
};

function providerReturning(output: unknown): LlmProvider {
  return {
    name: "fake",
    listModels: async () => [],
    generateJson: async () => output,
    generate: async <T>(req: GenerateRequest<T>) => req.schema.parse(output),
  };
}

const answer = (over: Partial<{ team_size: unknown; founded: unknown }>) => ({
  team_size: null,
  headquarters: null,
  founded: null,
  leaders: [],
  ...over,
});

function deps(provider: LlmProvider) {
  return { providers: { ollama: provider }, fetch, signal };
}

describe("runTier", () => {
  test("returns the accepted findings and counts the rejected ones", async () => {
    const provider = providerReturning(
      answer({
        team_size: { count: 40, ref: "d1", quote: "We are 40 salesmen." },
        founded: { year: 1950, ref: "d1", quote: "founded in 1948 by someone" },
      }),
    );
    const r = await runTier("search-local", factsCase, model, deps(provider));
    expect(r.ok).toBe(true);
    expect(r.findings.map((f) => f.kind)).toEqual(["team_size"]);
    expect(r.rejected).toBe(1);
  });

  test("a provider error is a result with ok false, not a throw", async () => {
    const provider: LlmProvider = {
      ...providerReturning({}),
      generateJson: async () => {
        throw new Error("model is gone");
      },
    };
    const r = await runTier("search-local", factsCase, model, deps(provider));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("model is gone");
    expect(r.findings).toEqual([]);
  });

  test("the site tier maps the organization data without a model", async () => {
    const c: FactsCase = {
      ...factsCase,
      orgData: [
        {
          url: "https://loman.example/",
          numberOfEmployees: { value: 40 },
          foundingDate: "1949-01-01",
          addressCountry: "United States",
          founders: [],
        },
      ],
    };
    const r = await runTier("site", c, null, deps(providerReturning({})));
    expect(r.findings.map((f) => f.kind)).toEqual(["team_size", "headquarters", "founded"]);
    expect(r.findings[1]?.value).toEqual({ country: "US" });
  });
});

function finding(kind: Finding["kind"], value: unknown, url = "https://src.example/a"): Finding {
  return { kind, value, sources: [{ url }], jobId: null } as Finding;
}

function result(domain: string, findings: Finding[], over: Partial<TierResult> = {}): TierResult {
  return { domain, findings, rejected: 0, ok: true, seconds: 1, ...over };
}

const sheet = (domain: string, over: Partial<FactsAnswer> = {}): FactsAnswer => ({
  domain,
  teamSizeBand: "unknown",
  hqCountry: null,
  foundedYear: null,
  where: {},
  ...over,
});

const run = (results: TierResult[]): TierRun => ({
  label: "t",
  tier: "search-local",
  model: "m",
  results,
});

describe("scoreTier", () => {
  test("team size is right when its band matches the sheet", () => {
    const answers = [sheet("a.example", { teamSizeBand: "11-50" })];
    const right = scoreTier(
      run([result("a.example", [finding("team_size", { count: 40 })])]),
      answers,
    );
    const wrong = scoreTier(
      run([result("a.example", [finding("team_size", { count: 60 })])]),
      answers,
    );
    expect(right.team_size.accuracy).toBe(1);
    expect(wrong.team_size.accuracy).toBe(0);
  });

  test("a founding year one off is right and two off is wrong", () => {
    const answers = [sheet("a.example", { foundedYear: 1949 })];
    const one = scoreTier(
      run([result("a.example", [finding("founded", { year: 1950 })])]),
      answers,
    );
    const two = scoreTier(
      run([result("a.example", [finding("founded", { year: 1951 })])]),
      answers,
    );
    expect(one.founded.accuracy).toBe(1);
    expect(two.founded.accuracy).toBe(0);
  });

  test("coverage counts companies with a finding and accuracy only the companies the sheet knows", () => {
    const answers = [
      sheet("a.example", { hqCountry: "US" }),
      sheet("b.example", { hqCountry: "DE" }),
      sheet("c.example"),
    ];
    const score = scoreTier(
      run([
        result("a.example", [finding("headquarters", { country: "US" })]),
        result("b.example", [finding("headquarters", { country: "FR" })]),
        result("c.example", [finding("headquarters", { country: "GB" })]),
        result("d.example", []),
      ]),
      answers,
    );
    expect(score.headquarters.coverage).toBe(0.75);
    expect(score.headquarters.accuracy).toBe(0.5);
  });

  test("the linkedin share counts team sizes whose source is on linkedin.com", () => {
    const score = scoreTier(
      run([
        result("a.example", [
          finding("team_size", { count: 40 }, "https://www.linkedin.com/company/loman"),
        ]),
        result("b.example", [finding("team_size", { count: 40 }, "https://notlinkedin.com/x")]),
      ]),
      [],
    );
    expect(score.linkedinTeamSizeShare).toBe(0.5);
  });

  test("correct share divides the right findings by the companies the sheet knows", () => {
    const answers = [
      sheet("a.example", { foundedYear: 1949 }),
      sheet("b.example", { foundedYear: 1960 }),
    ];
    const score = scoreTier(
      run([
        result("a.example", [finding("founded", { year: 1949 })]),
        result("b.example", []),
        result("c.example", [finding("founded", { year: 2000 })]),
        result("d.example", [finding("founded", { year: 2001 })]),
      ]),
      answers,
    );
    expect(score.founded.coverage).toBe(0.75);
    expect(score.founded.accuracy).toBe(1);
    expect(score.founded.correctShare).toBe(0.5);
    expect(score.correctShare).toBeCloseTo(0.5 / 3);
  });
});
