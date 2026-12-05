import { describe, expect, test } from "bun:test";
import { DEFAULT_LLM_OPTIONS, DossierSchema, fitScore } from "@willy/shared";
import {
  type ComparisonRow,
  compareRuns,
  type FitCase,
  type FitResult,
  type FitRun,
  runFitCase,
  verdict,
} from "../src/bakeoff/fit";
import type { GenerateRequest, LlmProvider } from "../src/llm/provider";
import fixture from "./fixtures/qualify/dossier.json";

const dossier = DossierSchema.parse(fixture);
const ref = dossier.signals[0]?.ref ?? "s1";

const fitCase: FitCase = {
  companyId: "00000000-0000-4000-8000-000000000001",
  serviceId: "00000000-0000-4000-8000-000000000002",
  domain: "salesman.example",
  service: {
    name: "Loman audit",
    pitch: "We audit sales floors.",
    targetSignals: ["tech:kubernetes", "hosting:aws"],
    disqualifiers: [],
  },
  dossier,
  v2Score: 60,
};

const llm = { model: "qwen3:32b", options: DEFAULT_LLM_OPTIONS };
const signal = new AbortController().signal;

function providerReturning(output: unknown): LlmProvider {
  return {
    name: "fake",
    listModels: async () => [],
    generateJson: async () => output,
    generate: async <T>(req: GenerateRequest<T>) => req.schema.parse(output),
  };
}

const claim = { text: "Runs on a cluster.", citations: [ref] };

describe("runFitCase", () => {
  test("returns the computed score, the ratings, how many were downgraded for lack of citations, and the seconds", async () => {
    const provider = providerReturning({
      rationale: [claim],
      disqualifiers: [],
      ratings: [
        { evidence: "strong", citations: [ref] },
        { evidence: "partial", citations: [] },
      ],
    });
    const r = await runFitCase(provider, fitCase, llm, signal);
    expect(r.ok).toBe(true);
    expect(r.ratings).toEqual(["strong", "none"]);
    expect(r.downgraded).toBe(1);
    expect(r.disqualified).toBe(false);
    expect(r.score).toBeGreaterThan(0);
    expect(r.score).toBeLessThan(100);
    expect(r.seconds).toBeGreaterThanOrEqual(0);
  });

  test("an answer over the caps is trimmed, not failed", async () => {
    const provider = providerReturning({
      rationale: Array.from({ length: 9 }, () => claim),
      disqualifiers: [],
      ratings: [
        { evidence: "strong", citations: [ref] },
        { evidence: "none", citations: [] },
        { evidence: "strong", citations: [ref] },
      ],
    });
    const r = await runFitCase(provider, fitCase, llm, signal);
    expect(r.ok).toBe(true);
    expect(r.ratings).toEqual(["strong", "none"]);
  });

  test("a schema failure is ok false with the error", async () => {
    const provider = providerReturning({ rationale: [], disqualifiers: [] });
    const r = await runFitCase(provider, fitCase, llm, signal);
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(r.score).toBeUndefined();
  });

  test("a disqualifier in the output marks the fit disqualified", async () => {
    const provider = providerReturning({
      rationale: [claim],
      disqualifiers: [{ text: "Has a security team.", citations: [ref] }],
      ratings: [
        { evidence: "none", citations: [] },
        { evidence: "none", citations: [] },
      ],
    });
    expect((await runFitCase(provider, fitCase, llm, signal)).disqualified).toBe(true);
  });
});

describe("runFitCase on a remote provider", () => {
  const output = {
    rationale: [claim],
    disqualifiers: [],
    ratings: [
      { evidence: "strong", citations: [ref] },
      { evidence: "none", citations: [] },
    ],
  };

  test("a remote provider fits through generateJson", async () => {
    let generated = 0;
    const provider: LlmProvider = {
      name: "openai",
      listModels: async () => [],
      generateJson: async () => output,
      generate: async () => {
        generated++;
        throw new Error("generate must not be called");
      },
    };
    const r = await runFitCase(provider, fitCase, llm, signal);
    expect(r.ok).toBe(true);
    expect(r.score).toBe(fitScore(["strong", "none"]));
    expect(generated).toBe(0);
  });

  test("a disqualifier citing only page refs does not disqualify", async () => {
    const fit = (cite: string) =>
      runFitCase(
        providerReturning({
          ...output,
          disqualifiers: [{ text: "Has a security team.", citations: [cite] }],
        }),
        fitCase,
        llm,
        signal,
      );
    expect((await fit("p1")).disqualified).toBe(false);
    expect((await fit("s2")).disqualified).toBe(true);
  });
});

function result(id: string, over: Partial<FitResult> = {}): FitResult {
  return {
    caseId: id,
    ok: true,
    score: 50,
    ratings: ["strong"],
    disqualified: false,
    seconds: 10,
    ...over,
  };
}

function run(label: string, results: FitResult[], over: Partial<FitRun> = {}): FitRun {
  return {
    label,
    model: label,
    numCtx: 16384,
    kvCache: "f16",
    results,
    loaded: { sizeBytes: 100, vramBytes: 100 },
    peakVramMb: 10_000,
    ...over,
  };
}

describe("compareRuns", () => {
  test("counts schema failures and compares ready at the cutoff", () => {
    const baseline = run("base", [
      result("a", { score: 80 }),
      result("b", { score: 70 }),
      result("c", { score: 20 }),
      result("d", { score: 10 }),
    ]);
    const other = run(
      "other",
      [
        result("a", { score: 75 }),
        result("b", { score: 40, downgraded: 2, promptTokens: 9000 }),
        result("c", { score: 45 }),
        { caseId: "d", ok: false, error: "bad json", seconds: 20 },
      ],
      { loaded: { sizeBytes: 100, vramBytes: 80 }, peakVramMb: 9000 },
    );
    const c = compareRuns(baseline, other, 60);
    expect(c.schemaFailures).toBe(1);
    expect(c.downgradedRatings).toBe(2);
    expect(c.readyAgreement).toBeCloseTo(2 / 3, 10);
    expect(c.spearman).toBeCloseTo(0.5, 10);
    expect(c.promptTokensMax).toBe(9000);
    expect(c.secondsPerFit).toBeCloseTo(12.5, 10);
    expect(c.gpuShare).toBe(0.8);
    expect(c.peakVramMb).toBe(9000);
  });
});

function row(label: string, over: Partial<ComparisonRow>): ComparisonRow {
  return {
    label,
    schemaFailures: 0,
    downgradedRatings: 0,
    readyAgreement: 0.95,
    spearman: 0.9,
    ratingAgreement: 0.8,
    disqualifierAgreement: 1,
    promptTokensMax: 8000,
    secondsPerFit: 5,
    gpuShare: 1,
    peakVramMb: 12_000,
    ...over,
  };
}

describe("verdict", () => {
  test("takes the lowest peak VRAM among runs fully on the GPU with agreement >= 0.9 and Spearman >= 0.8", () => {
    const v = verdict([
      row("big", { peakVramMb: 22_000 }),
      row("mid", { peakVramMb: 15_000, spearman: 0.85 }),
      row("small", { peakVramMb: 7_000, readyAgreement: 0.8 }),
      row("spill", { peakVramMb: 5_000, gpuShare: 0.9 }),
      row("poor", { peakVramMb: 6_000, spearman: 0.5 }),
    ]);
    expect(v.lowestVram).toBe("mid");
    expect(v.under16Gb).toBe("mid");
  });

  test("names the best run under 16 GB separately from the lowest", () => {
    const v = verdict([
      row("a", { peakVramMb: 9_000, spearman: 0.82 }),
      row("b", { peakVramMb: 12_000, spearman: 0.95 }),
      row("c", { peakVramMb: 20_000, spearman: 0.99 }),
    ]);
    expect(v.lowestVram).toBe("a");
    expect(v.under16Gb).toBe("b");
  });

  test("names none when no run qualifies", () => {
    expect(verdict([row("x", { gpuShare: 0.5 }), row("y", { spearman: 0.1 })])).toEqual({
      lowestVram: null,
      under16Gb: null,
    });
  });
});
