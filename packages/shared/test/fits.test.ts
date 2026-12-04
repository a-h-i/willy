import { expect, test } from "bun:test";
import { z } from "zod";
import { FitSnapshotSchema, flaggableKeys, type RuleResultCopy } from "../src/fit-snapshot";
import {
  DossierSchema,
  dossierRefs,
  fitOutputSchema,
  fitOutputSchemaV3,
  fitScore,
  ratingCounts,
} from "../src/fits";
import { modelCapability, modelRequirement } from "../src/llm";

const output = (citation: string, over: Record<string, unknown> = {}) => ({
  rationale: [{ text: "Runs Kubernetes", citations: [citation] }],
  disqualifiers: [],
  score: 70,
  ...over,
});

test("per-call fit schema rejects refs outside the dossier", () => {
  const schema = fitOutputSchema(["s1", "p1"]);
  expect(schema.safeParse(output("s2")).success).toBe(false);
  expect(schema.safeParse(output("p1")).success).toBe(true);
  expect(fitOutputSchema([]).safeParse(output("s1")).success).toBe(false);
  expect(
    fitOutputSchema([]).safeParse(output("s1", { rationale: [{ text: "x", citations: [] }] }))
      .success,
  ).toBe(true);
});

test("fit schema JSON puts rationale before score", () => {
  const json = z.toJSONSchema(fitOutputSchema(["s1"])) as { properties: object };
  expect(Object.keys(json.properties)).toEqual(["rationale", "disqualifiers", "score"]);
});

test("fit output rejects score 101 and empty rationale", () => {
  const schema = fitOutputSchema(["s1"]);
  expect(schema.safeParse(output("s1", { score: 101 })).success).toBe(false);
  expect(schema.safeParse(output("s1", { rationale: [] })).success).toBe(false);
});

test('model capability adds :latest and rejects "hf.co/x/y"', () => {
  expect(modelCapability("ollama", "Qwen3")).toBe("llm:ollama:qwen3:latest");
  expect(modelCapability("ollama", "qwen3:32b")).toBe("llm:ollama:qwen3:32b");
  expect(modelCapability("ollama", "hf.co/x/y")).toBeNull();
});

test("another provider's model name is its capability as it is, or none", () => {
  expect(modelCapability("openai", "deepseek-chat")).toBe("llm:openai:deepseek-chat");
  expect(modelCapability("openai", "gpt-4.1")).toBe("llm:openai:gpt-4.1");
  expect(modelCapability("openai", "DeepSeek-V3")).toBeNull();
  expect(modelCapability("openai", "deepseek-ai/deepseek-v3")).toBeNull();
  expect(modelCapability("openai", "ft:a:b")).toBeNull();
  expect(modelCapability("openai", "")).toBeNull();
});

test("fitScore: strong, partial, none, none is 42; all strong 100; all none 0; one weak 33; partial, partial, weak 56", () => {
  expect(fitScore(["strong", "partial", "none", "none"])).toBe(42);
  expect(fitScore(["strong", "strong", "strong"])).toBe(100);
  expect(fitScore(["none", "none"])).toBe(0);
  expect(fitScore(["weak"])).toBe(33);
  expect(fitScore(["partial", "partial", "weak"])).toBe(56);
});

test("the v3 schema needs exactly one rating per target and, without targets, a score", () => {
  const base = { rationale: [{ text: "Runs Kubernetes", citations: ["s1"] }], disqualifiers: [] };
  const rating = (evidence: string, citations: string[] = []) => ({ evidence, citations });
  const two = fitOutputSchemaV3(["s1", "p1"], 2);
  expect(
    two.safeParse({ ...base, ratings: [rating("strong", ["s1"]), rating("none")] }).success,
  ).toBe(true);
  expect(two.safeParse({ ...base, ratings: [rating("strong", ["s1"])] }).success).toBe(false);
  expect(
    two.safeParse({ ...base, ratings: [rating("none"), rating("none"), rating("none")] }).success,
  ).toBe(false);
  expect(
    two.safeParse({ ...base, ratings: [rating("weak", ["s2"]), rating("none")] }).success,
  ).toBe(false);
  expect(two.safeParse({ ...base, ratings: [rating("great"), rating("none")] }).success).toBe(
    false,
  );
  expect(Object.keys((z.toJSONSchema(two) as { properties: object }).properties)).toEqual([
    "rationale",
    "disqualifiers",
    "ratings",
  ]);
  const none = fitOutputSchemaV3(["s1"], 0);
  expect(none.safeParse({ ...base, score: 40 }).success).toBe(true);
  expect(none.safeParse({ ...base, ratings: [] }).success).toBe(false);
  expect(none.safeParse({ ...base, score: 101 }).success).toBe(false);
});

test('ratingCounts: "1 strong, 1 partial of 4 targets", "none of 3 targets"', () => {
  expect(ratingCounts(["strong", "partial", "none", "none"])).toBe(
    "1 strong, 1 partial of 4 targets",
  );
  expect(ratingCounts(["weak", "strong", "strong", "weak"])).toBe("2 strong, 2 weak of 4 targets");
  expect(ratingCounts(["none", "none", "none"])).toBe("none of 3 targets");
});

const SNAPSHOT = {
  version: 1,
  trigger: "first",
  jobId: "00000000-0000-4000-8000-000000000001",
  service: {
    slug: "mail",
    name: "Mail",
    pitch: "We move your mail.",
    priceNotes: "",
    targetSignals: ["Uses Google mail"],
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
  promptVersion: "qualify-v3",
  promptHash: "0123456789abcdef",
  workerBuild: "0.1.0",
  apiBuild: "0.1.0",
  flagged: [],
};

test("a fit snapshot parses with a known trigger and is refused with one outside the enum", () => {
  expect(FitSnapshotSchema.safeParse(SNAPSHOT).success).toBe(true);
  expect(FitSnapshotSchema.safeParse({ ...SNAPSHOT, trigger: "grandfathered" }).success).toBe(true);
  expect(FitSnapshotSchema.safeParse({ ...SNAPSHOT, trigger: "unknown" }).success).toBe(false);
  expect(FitSnapshotSchema.safeParse({ ...SNAPSHOT, version: 3 }).success).toBe(false);
});

const V2_SNAPSHOT = {
  ...SNAPSHOT,
  version: 2,
  llm: {
    provider: "ollama",
    model: "qwen3:32b",
    fragments: [],
    options: { temperature: 0, numCtx: 16384 },
  },
  prompt: { system: "You judge.", user: "# Service", sha256: "ab".repeat(32) },
};

test("a version 2 snapshot needs the model options and the exact prompt, and a version 1 snapshot needs neither", () => {
  expect(FitSnapshotSchema.safeParse(V2_SNAPSHOT).success).toBe(true);
  const { prompt: _prompt, ...noPrompt } = V2_SNAPSHOT;
  expect(FitSnapshotSchema.safeParse(noPrompt).success).toBe(false);
  expect(FitSnapshotSchema.safeParse({ ...V2_SNAPSHOT, llm: SNAPSHOT.llm }).success).toBe(false);
  expect(FitSnapshotSchema.safeParse({ ...SNAPSHOT, version: 2 }).success).toBe(false);
  const v1: unknown = { ...SNAPSHOT, prompt: V2_SNAPSHOT.prompt };
  expect(FitSnapshotSchema.parse(v1)).not.toHaveProperty("prompt");
});

test("flaggableKeys: the signal keys the fit cites and its rules matched or missed on, without pages, each once", () => {
  const sentence = (...citationKeys: string[]) => ({ text: "x", citationKeys });
  const rules: RuleResultCopy = {
    score: 30,
    passed: true,
    disqualified: false,
    matches: [
      {
        ruleId: "mx",
        label: "Google mail",
        points: 30,
        disqualify: false,
        signalKeys: ["mx:google", "tech:go"],
        checked: [],
      },
    ],
    misses: [
      {
        ruleId: "jobs",
        label: "Hiring",
        points: 10,
        disqualify: false,
        reason: { kind: "short", needed: 3, signalKeys: ["job:ops"] },
      },
      {
        ruleId: "k8s",
        label: "Kubernetes",
        points: 10,
        disqualify: false,
        reason: { kind: "none" },
      },
    ],
  };
  const fit = {
    rationale: [sentence("mx:google", "page:https://loman.example/about")],
    disqualifiers: [sentence("tech:rails")],
    ratings: [sentence("job:sre")],
  };

  expect(flaggableKeys(fit, rules).sort()).toEqual([
    "job:ops",
    "job:sre",
    "mx:google",
    "tech:go",
    "tech:rails",
  ]);
  expect(flaggableKeys({ ...fit, ratings: null }, null).sort()).toEqual([
    "mx:google",
    "tech:rails",
  ]);
});

test("a snapshot keeps a stored service as it was, even one the service edit limits would refuse", () => {
  const service = { ...SNAPSHOT.service, slug: "Mail Service", priorityWeight: 2 };
  expect(FitSnapshotSchema.safeParse({ ...SNAPSHOT, service }).success).toBe(true);
});

test("a Gemini model requires llm:gemini, any other model its own capability, an invalid name nothing", () => {
  expect(modelRequirement("gemini", "gemini-3.5-flash-lite")).toBe("llm:gemini");
  expect(modelRequirement("gemini", "Bad Name")).toBeNull();
  expect(modelRequirement("openai", "deepseek-chat")).toBe("llm:openai:deepseek-chat");
  expect(modelRequirement("ollama", "qwen3:32b")).toBe("llm:ollama:qwen3:32b");
});

test("fit citations may name w refs from the dossier only", () => {
  const source = (n: number) => ({
    n,
    ref: `w${n}`,
    url: `https://acme.io/${n}`,
    title: `Acme ${n}`,
    citedText: "Acme sells seats.",
  });
  const dossier = {
    company: { name: "Acme", domain: "acme.io", facts: {}, sourceFacts: [] },
    signals: [],
    ruleMatches: [],
    pages: [],
    research: { brief: "## Company\nAcme sells seats [w1] [w2].", sources: [source(1), source(2)] },
  };
  const schema = fitOutputSchemaV3(dossierRefs(DossierSchema.parse(dossier)), 1);
  const rated = (citations: string[]) => ({
    rationale: [{ text: "Sells seats.", citations }],
    disqualifiers: [],
    ratings: [{ evidence: "strong", citations }],
  });
  expect(schema.safeParse(rated(["w1"])).success).toBe(true);
  expect(schema.safeParse(rated(["w9"])).success).toBe(false);
});

test("flaggableKeys leaves out web keys", () => {
  const fit = {
    rationale: [{ citationKeys: ["web:ab", "trait:usesLlmApis:yes"] }],
    disqualifiers: [{ citationKeys: ["web:cd"] }],
    ratings: null,
  };
  expect(flaggableKeys(fit, null)).toEqual(["trait:usesLlmApis:yes"]);
});
