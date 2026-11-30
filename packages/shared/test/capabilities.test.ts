import { expect, test } from "bun:test";
import { CapabilitySchema, expandCapabilities, satisfies } from "../src/capabilities";

test("exact and prefix capabilities satisfy", () => {
  expect(satisfies(["net"], ["net", "tool:httpx"])).toBe(true);
  expect(satisfies(["llm:ollama"], ["llm:ollama:qwen3:14b"])).toBe(true);
  expect(satisfies(["llm:ollama:qwen3"], ["llm:ollama:qwen3:14b"])).toBe(true);
});

test("partial segments and missing capabilities don't satisfy", () => {
  expect(satisfies(["llm:oll"], ["llm:ollama"])).toBe(false);
  expect(satisfies(["tool:httpx"], ["net"])).toBe(false);
  expect(satisfies([], [])).toBe(true);
});

test("expandCapabilities adds every segment prefix without duplicates", () => {
  expect(expandCapabilities(["llm:ollama:qwen3:14b", "llm:ollama"]).sort()).toEqual([
    "llm",
    "llm:ollama",
    "llm:ollama:qwen3",
    "llm:ollama:qwen3:14b",
  ]);
  expect(expandCapabilities([])).toEqual([]);
});

test("capability schema accepts colon-separated lower-case segments only", () => {
  expect(CapabilitySchema.safeParse("llm:ollama:qwen3:14b").success).toBe(true);
  expect(CapabilitySchema.safeParse("LLM").success).toBe(false);
  expect(CapabilitySchema.safeParse("a::b").success).toBe(false);
});
