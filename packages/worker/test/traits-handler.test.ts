import { describe, expect, test } from "bun:test";
import type { TraitsPayload } from "@willy/shared";
import { createTraits } from "../src/handlers/traits";
import type { JsonRequest, LlmProvider } from "../src/llm/provider";

const payload: TraitsPayload = {
  researchId: "00000000-0000-4000-8000-000000000001",
  model: {
    provider: "openai",
    model: "deepseek-flash",
    options: { temperature: 0, numCtx: 16384 },
  },
  prompt: { version: "traits-v1", system: "Extract traits.", user: "<brief>\nLoman.\n</brief>" },
  schema: { type: "object" },
};

describe("traits handler", () => {
  test("the traits handler asks with thinking off", async () => {
    const requests: JsonRequest[] = [];
    const output = { usesLlmApis: { value: "yes", sources: [1], reason: "It calls GPT." } };
    const openai: LlmProvider = {
      name: "openai",
      listModels: async () => [],
      generate: async () => {
        throw new Error("generate is not used");
      },
      async generateJson(req) {
        requests.push(req);
        return output;
      },
    };
    const traits = createTraits({ openai });

    const result = await traits(payload, { signal: new AbortController().signal, log: () => {} });

    expect(result).toEqual({ output });
    expect(requests).toMatchObject([
      {
        model: "deepseek-flash",
        system: "Extract traits.",
        prompt: "<brief>\nLoman.\n</brief>",
        jsonSchema: { type: "object" },
        thinking: false,
      },
    ]);
  });
});
