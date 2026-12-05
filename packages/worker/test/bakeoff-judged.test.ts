import { describe, expect, test } from "bun:test";
import { DEFAULT_LLM_OPTIONS, type Dossier, DossierSchema, dossierRefs } from "@willy/shared";
import {
  assertComparable,
  compareJudged,
  fitResearchedCase,
  type JudgedCase,
  type JudgedFit,
  type JudgeVerdict,
  judgedProvider,
  researchedDossier,
} from "../src/bakeoff/judged";
import type { LlmProvider } from "../src/llm/provider";

const verdict = (c: string, score: number, disqualified = false): JudgeVerdict => ({
  case: c,
  score,
  disqualified,
});
const fit = (c: string, score: number, disqualified = false): JudgedFit => ({
  case: c,
  ok: true,
  score,
  disqualified,
});
const failed = (c: string): JudgedFit => ({ case: c, ok: false, error: "bad json" });

describe("compareJudged", () => {
  test("counts over-scores past 20 points and wrong disqualifications", () => {
    const r = compareJudged(
      [verdict("a", 20), verdict("b", 50)],
      [fit("a", 30), fit("b", 50)],
      [fit("a", 45), fit("b", 50, true)],
    );
    expect(r.baseline.overScored).toBe(0);
    expect(r.researched.overScored).toBe(1);
    expect(r.researched.wrongDisqualified).toBe(1);
    expect(r.passes).toBe(false);
  });

  test("passes when researched fits are no worse on both counts", () => {
    const r = compareJudged(
      [verdict("a", 20), verdict("b", 50)],
      [fit("a", 60), fit("b", 50)],
      [fit("a", 60), fit("b", 55)],
    );
    expect(r.baseline.overScored).toBe(1);
    expect(r.researched.overScored).toBe(1);
    expect(r.passes).toBe(true);
  });

  test("compares only cases both arms fitted and fails on more researched failures", () => {
    const verdicts = [verdict("a", 20), verdict("b", 20), verdict("c", 20)];
    const baseline = [fit("a", 20), fit("b", 80), failed("c")];
    const researched = [fit("a", 20), failed("b"), failed("c")];
    const r = compareJudged(verdicts, baseline, researched);
    expect(r.compared).toBe(1);
    expect(r.baseline.overScored).toBe(0);
    expect(r.baseline.failures).toBe(1);
    expect(r.researched.failures).toBe(2);
    expect(r.passes).toBe(false);
  });

  test("uses effective scores", () => {
    const r = compareJudged([verdict("a", 0, true)], [fit("a", 60, true)], [fit("a", 60, true)]);
    expect(r.researched.overScored).toBe(0);
    expect(r.researched.wrongDisqualified).toBe(0);
    expect(r.researched.meanSignedError).toBe(0);
  });
});

describe("researchedDossier", () => {
  const dossier: Dossier = {
    company: { name: "Acme", domain: "acme.test", facts: {}, sourceFacts: [] },
    signals: [],
    ruleMatches: [],
    pages: [],
  };
  const judgedCase: JudgedCase = {
    case: "case-01",
    domain: "acme.test",
    service: { name: "S", pitch: "p", targetSignals: ["t"], disqualifiers: [] },
    dossier,
  };

  test("adds w refs and trait signals the v5 prompt can cite", () => {
    const result = researchedDossier(
      judgedCase,
      {
        text: "Acme sells to EU banks [w1].",
        sources: [
          {
            n: 1,
            url: "https://acme.test/about",
            title: "About",
            citedText: "Acme sells to EU banks.",
          },
        ],
        usage: { promptTokens: 1, completionTokens: 1, serverToolUse: {} },
        seconds: 1,
      },
      [{ trait: "compliance", answer: "gdpr_dpa", sources: [1], reason: "EU banks" }],
      "2026-12-04T10:00:00.000Z",
    );
    const refs = dossierRefs(result);
    expect(refs).toContain("w1");
    expect(refs).toContain("s1");
    expect(result.research?.brief).toBe("Acme sells to EU banks [w1].");
    expect(() => DossierSchema.parse(result)).not.toThrow();
  });
});

describe("fitResearchedCase", () => {
  const dossier: Dossier = {
    company: { name: "Acme", domain: "acme.test", facts: {}, sourceFacts: [] },
    signals: [],
    ruleMatches: [],
    pages: [],
  };
  const c: JudgedCase = {
    case: "case-01",
    domain: "acme.test",
    service: { name: "S", pitch: "p", targetSignals: ["t"], disqualifiers: [] },
    dossier,
  };
  const answer = {
    text: "Acme [w1].",
    sources: [{ n: 1, url: "https://acme.test/a", title: "A", citedText: "Acme." }],
    usage: { promptTokens: 1, completionTokens: 1, serverToolUse: {} },
    seconds: 1,
  };
  const cfg = {
    model: "m",
    researchModel: "m",
    options: DEFAULT_LLM_OPTIONS,
    signal: new AbortController().signal,
  };
  const provider = (over: Partial<LlmProvider>): LlmProvider => ({
    name: "openai",
    listModels: async () => [],
    generate: async () => {
      throw new Error("unused");
    },
    generateJson: async () => ({}),
    research: async () => answer,
    ...over,
  });

  test("a research failure is a failed fit", async () => {
    const r = await fitResearchedCase(
      provider({
        research: async () => {
          throw new Error("search down");
        },
      }),
      c,
      cfg,
    );
    expect(r.ok).toBe(false);
    expect(r.error).toContain("search down");
    expect(compareJudged([verdict("case-01", 20)], [fit("case-01", 20)], [r]).passes).toBe(false);
  });

  test("a traits failure is a failed fit", async () => {
    const r = await fitResearchedCase(
      provider({
        generateJson: async () => {
          throw new Error("traits bad json");
        },
      }),
      c,
      cfg,
    );
    expect(r.ok).toBe(false);
    expect(r.error).toContain("traits bad json");
  });
});

describe("assertComparable", () => {
  const arm = (model: string, fits: JudgedFit[]) => ({ provider: "openai", model, fits });
  const verdicts = [verdict("a", 20)];

  test("accepts arms on one model with a fit per verdict", () => {
    expect(() =>
      assertComparable(verdicts, arm("m", [fit("a", 20)]), arm("m", [fit("a", 20)])),
    ).not.toThrow();
  });

  test("refuses arms on different models", () => {
    expect(() =>
      assertComparable(verdicts, arm("m", [fit("a", 20)]), arm("n", [fit("a", 20)])),
    ).toThrow(/model/);
  });

  test("refuses a verdict case with no fit entry in an arm", () => {
    expect(() => assertComparable(verdicts, arm("m", [fit("a", 20)]), arm("m", []))).toThrow(
      /case a/,
    );
  });
});

describe("judgedProvider", () => {
  test("judged defaults to the deepseek provider with WILLY_DEEPSEEK_API_TOKEN", () => {
    const provider = judgedProvider(undefined, { WILLY_DEEPSEEK_API_TOKEN: "sk-x" });
    expect(provider.name).toBe("deepseek");
    expect(provider.research).toBeDefined();
    expect(() => judgedProvider(undefined, {})).toThrow("WILLY_DEEPSEEK_API_TOKEN is required");
    expect(judgedProvider("ollama", {}).name).toBe("ollama");
    expect(() => judgedProvider("gemini", {})).toThrow("--provider is deepseek, openai or ollama");
  });
});
