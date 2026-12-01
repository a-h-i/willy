import { expect, test } from "bun:test";
import { z } from "zod";
import { fitOutputSchema } from "../src/fits";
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
