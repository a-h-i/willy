import { expect, test } from "bun:test";
import { z } from "zod";
import { fitOutputSchema, fitOutputSchemaV3, fitScore, ratingCounts } from "../src/fits";
import { modelCapability } from "../src/llm";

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
