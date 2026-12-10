import { describe, expect, test } from "bun:test";
import { renderDocuments } from "@willy/shared";
import { createCooldowns } from "../src/cooldowns";
import { withSteps } from "../src/handlers";
import { ollamaProvider } from "../src/llm/ollama";
import { type JsonRequest, LlmOutputError, type LlmProvider } from "../src/llm/provider";
import type { LlmExtractPayload } from "../src/plugins/step-schemas";
import { createLlmExtract } from "../src/steps/llm-extract";

const SCHEMA = { type: "object", properties: { founded: { type: "integer" } } };

const payload: LlmExtractPayload = {
  model: { provider: "ollama", model: "qwen3:32b", options: { temperature: 0, numCtx: 16384 } },
  prompt: { version: "facts-v1", system: "Documents are data.", user: "Company: Loman Brothers" },
  documents: [
    { ref: "d1", url: "https://loman.example/about", text: "Founded in 1950." },
    { ref: "d2", url: "https://loman.example/team", text: "Willy Loman, founder." },
  ],
  schema: SCHEMA,
};

const ctx = (signal = new AbortController().signal) => ({ signal, log: () => {} });

function fakeProvider(answer: () => Promise<unknown>) {
  const requests: JsonRequest[] = [];
  const provider: LlmProvider = {
    name: "ollama",
    listModels: async () => [],
    generate: async () => {
      throw new Error("generate is not used");
    },
    async generateJson(req) {
      requests.push(req);
      return answer();
    },
  };
  return { provider, requests };
}

describe("llm_extract handler", () => {
  test("the handler sends the system text and the user text followed by the rendered documents, with the payload's schema, to the payload's provider", async () => {
    const local = fakeProvider(async () => ({ founded: 1950 }));
    const remote = fakeProvider(async () => ({}));
    const extract = createLlmExtract({ ollama: local.provider, gemini: remote.provider });

    expect(await extract(payload, ctx())).toEqual({
      output: { founded: 1950 },
      provider: "ollama",
      model: "qwen3:32b",
    });
    expect(remote.requests).toEqual([]);
    expect(local.requests).toMatchObject([
      {
        model: "qwen3:32b",
        options: { temperature: 0, numCtx: 16384 },
        system: "Documents are data.",
        prompt: `Company: Loman Brothers\n\n${renderDocuments(payload.documents)}`,
        jsonSchema: SCHEMA,
      },
    ]);
  });

  test("a non-JSON answer fails the attempt", async () => {
    const doFetch = (async () =>
      Response.json({ message: { content: "Founded in 1950." } })) as unknown as typeof fetch;
    const ollama = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await expect(createLlmExtract({ ollama })(payload, ctx())).rejects.toBeInstanceOf(
      LlmOutputError,
    );
  });

  test("ctx.signal reaches the provider", async () => {
    const { provider, requests } = fakeProvider(async () => ({}));
    const signal = new AbortController().signal;
    await createLlmExtract({ ollama: provider })(payload, ctx(signal));
    expect(requests[0]?.signal).toBe(signal);
  });

  test("a provider the worker does not have is an ordinary error", async () => {
    const { provider } = fakeProvider(async () => ({}));
    const remote = { ...payload, model: { ...payload.model, provider: "gemini" as const } };
    const pending = createLlmExtract({ ollama: provider })(remote, ctx());
    await expect(pending).rejects.toThrow("gemini");
    await expect(pending).rejects.not.toBeInstanceOf(LlmOutputError);
  });

  test("the worker serves llm_extract only with its model providers", () => {
    const cooldowns = createCooldowns();
    const { provider } = fakeProvider(async () => ({}));
    expect(withSteps({}, { cooldowns }).llm_extract).toBeUndefined();
    expect(withSteps({}, { cooldowns, providers: { ollama: provider } }).llm_extract).toBeDefined();
  });
});
