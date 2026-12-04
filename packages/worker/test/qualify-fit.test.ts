import { describe, expect, test } from "bun:test";
import { DossierSchema, type LlmRequest, type QualifyFitPayload } from "@willy/shared";
import { createCooldowns } from "../src/cooldowns";
import { basePromptsFor, createQualifyFit, withQualifyFit } from "../src/handlers/qualify-fit";
import { createGeminiLimiter, geminiProvider } from "../src/llm/gemini";
import { ollamaProvider } from "../src/llm/ollama";
import { type JsonRequest, LlmOutputError, type LlmProvider } from "../src/llm/provider";
import fixture from "./fixtures/qualify/dossier.json";

const payload: QualifyFitPayload = {
  companyId: "00000000-0000-4000-8000-000000000001",
  serviceId: "00000000-0000-4000-8000-000000000002",
  service: {
    name: "SOC 2 readiness",
    pitch: "We get small SaaS teams audit-ready.",
    targetSignals: ["tech:kubernetes", "hosting:aws"],
    disqualifiers: ["already has a dedicated security team"],
  },
  dossier: DossierSchema.parse(fixture),
};

const llm: LlmRequest = {
  provider: "ollama",
  model: "qwen3:14b",
  options: { temperature: 0, numCtx: 8192 },
  system: "You judge how well one service fits one company.",
  user: "# Service\nName: SOC 2 readiness",
  jsonSchema: { type: "object", properties: { rationale: { type: "array" } } },
};

const ctx = { signal: new AbortController().signal, log: () => {}, llm };

function fakeProvider(output: unknown) {
  const requests: JsonRequest[] = [];
  const provider: LlmProvider = {
    name: "ollama",
    listModels: async () => [],
    generate: async () => {
      throw new Error("generate is not called");
    },
    async generateJson(req) {
      requests.push(req);
      return output;
    },
  };
  return { provider, requests };
}

describe("qualify_fit handler", () => {
  test("the handler sends the system, user prompt, JSON schema, model and options it is given and returns the output untouched", async () => {
    const output = { rationale: [{ text: "Runs Kubernetes", citations: ["s99"] }], score: 140 };
    const { provider, requests } = fakeProvider(output);
    const result = await createQualifyFit({ ollama: provider })(payload, ctx);
    expect(result).toEqual({ output });
    expect(requests).toEqual([
      {
        model: "qwen3:14b",
        options: { temperature: 0, numCtx: 8192 },
        system: llm.system,
        prompt: llm.user,
        jsonSchema: llm.jsonSchema,
        signal: ctx.signal,
      },
    ]);
  });

  test("a fit lease without llm fails without calling the model", async () => {
    const { provider, requests } = fakeProvider({});
    await expect(
      createQualifyFit({ ollama: provider })(payload, { ...ctx, llm: undefined }),
    ).rejects.toThrow("no llm");
    expect(requests).toHaveLength(0);
  });

  test("an unknown provider fails without calling the model", async () => {
    const { provider, requests } = fakeProvider({});
    await expect(createQualifyFit({ other: provider })(payload, ctx)).rejects.toThrow(/provider/);
    expect(requests).toHaveLength(0);
  });

  test("non-JSON output fails the attempt", async () => {
    const fetch = (async () =>
      Response.json({
        message: { content: "Attention must be paid." },
      })) as unknown as typeof globalThis.fetch;
    const ollama = ollamaProvider({ baseUrl: "http://ollama.test", fetch });
    await expect(createQualifyFit({ ollama })(payload, ctx)).rejects.toBeInstanceOf(LlmOutputError);
  });
});

describe("qualify_fit on gemini", () => {
  test("a qualify_fit lease naming gemini runs through the Gemini provider with the qualify schema as responseJsonSchema", async () => {
    const bodies: { generationConfig: { responseJsonSchema: unknown } }[] = [];
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ candidates: [{ content: { parts: [{ text: "{}" }] } }] });
    }) as typeof globalThis.fetch;
    const gemini = geminiProvider({
      token: "AIza-test",
      cooldowns: createCooldowns(),
      limiter: createGeminiLimiter({ rpm: null, rpd: null }),
      fetch,
    });
    const handlers = withQualifyFit({}, { gemini }, ["llm:gemini"]);
    expect(handlers.qualify_fit).toBeDefined();
    await handlers.qualify_fit?.(payload, { ...ctx, llm: { ...llm, provider: "gemini" } });
    expect(bodies[0]?.generationConfig.responseJsonSchema).toEqual(llm.jsonSchema);
  });
});

describe("qualify_fit registration", () => {
  const base = { ping: async () => "pong" };
  const { provider } = fakeProvider({});

  test("is offered when discovery found a model", () => {
    const out = withQualifyFit(base, { ollama: provider }, ["llm:ollama:qwen3:32b"]);
    expect(Object.keys(out)).toContain("qualify_fit");
  });

  test("is not offered when discovery found no model", () => {
    const out = withQualifyFit(base, { ollama: provider }, ["net"]);
    expect(Object.keys(out)).not.toContain("qualify_fit");
  });

  test("the worker reports no qualify prompt", () => {
    expect(basePromptsFor()).toEqual([]);
  });
});
