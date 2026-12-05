import { describe, expect, test } from "bun:test";
import { JOBS, type ResearchPayload } from "@willy/shared";
import { createCooldowns } from "../src/cooldowns";
import { withSteps } from "../src/handlers";
import { createResearch } from "../src/handlers/research";
import { ollamaProvider } from "../src/llm/ollama";
import { createOpenAiLimiter, deepseekProvider } from "../src/llm/openai";
import type { LlmProvider, ResearchAnswer, ResearchRequest } from "../src/llm/provider";

const payload: ResearchPayload = {
  model: { provider: "openai", model: "deepseek-flash" },
  prompt: { version: "research-v1", system: "Describe the company.", user: "Company: Loman" },
  promptHash: "0".repeat(64),
  serviceSlugs: ["cloud"],
  holdsFits: true,
};

const answer: ResearchAnswer = {
  text: "## Company\nLoman sells on the road [w1].",
  sources: [
    {
      n: 1,
      url: "https://loman.example/about",
      title: "About",
      citedText: "Loman sells on the road [w1].",
    },
  ],
  usage: { promptTokens: 1200, completionTokens: 300, serverToolUse: { web_search: 2 } },
  seconds: 37.5,
};

describe("research handler", () => {
  test("the research handler returns the provider's brief as the job result", async () => {
    const requests: ResearchRequest[] = [];
    const openai: LlmProvider = {
      name: "openai",
      listModels: async () => [],
      generate: async () => {
        throw new Error("generate is not used");
      },
      generateJson: async () => {
        throw new Error("generateJson is not used");
      },
      async research(req) {
        requests.push(req);
        return answer;
      },
    };
    const research = createResearch({ openai });

    const result = await research(payload, { signal: new AbortController().signal, log: () => {} });

    expect(JOBS.research.result.parse(result)).toEqual(answer);
    expect(requests).toMatchObject([
      { model: "deepseek-flash", system: "Describe the company.", prompt: "Company: Loman" },
    ]);
  });

  test("a worker whose only researching provider is deepseek handles research jobs", async () => {
    const seen: { url: string; body: { model?: string; tools?: unknown } }[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push({
          url: new URL(req.url).pathname,
          body: (await req.json()) as { model?: string; tools?: unknown },
        });
        return Response.json({
          choices: [{ message: { content: "Loman sells [About](https://loman.example/about)." } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      },
    });
    try {
      const cooldowns = createCooldowns();
      const deepseek = deepseekProvider({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "k",
        limiter: createOpenAiLimiter({ rpm: null, rpd: null }, undefined, "llm:deepseek"),
        cooldowns,
      });
      const steps = withSteps(
        {},
        {
          cooldowns,
          providers: { ollama: ollamaProvider({ baseUrl: "http://127.0.0.1:1" }), deepseek },
        },
      );
      expect(steps.research).toBeDefined();

      const result = await steps.research?.(
        { ...payload, model: { provider: "deepseek", model: "deepseek-flash" } },
        { signal: new AbortController().signal, log: () => {} },
      );

      expect(JOBS.research.result.parse(result).sources[0]?.url).toBe(
        "https://loman.example/about",
      );
      expect(seen).toMatchObject([
        {
          url: "/chat/completions",
          body: { model: "deepseek-flash", tools: [{ type: "deepseek_web_search" }] },
        },
      ]);
    } finally {
      server.stop(true);
    }
  });
});
