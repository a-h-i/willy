import { expect, test } from "bun:test";
import { CapabilitySchema } from "../src/capabilities";

test("capability schema accepts colon-separated lower-case segments only", () => {
  expect(CapabilitySchema.safeParse("llm:ollama:qwen3:14b").success).toBe(true);
  expect(CapabilitySchema.safeParse("LLM").success).toBe(false);
  expect(CapabilitySchema.safeParse("a::b").success).toBe(false);
});
