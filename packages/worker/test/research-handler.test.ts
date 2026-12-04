import { describe, expect, test } from "bun:test";
import { JOBS, type ResearchPayload } from "@willy/shared";
import { createResearch } from "../src/handlers/research";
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
});
