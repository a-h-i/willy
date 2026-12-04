import { afterEach, describe, expect, test } from "bun:test";
import { ApiClient } from "../src/client";
import { createCooldowns } from "../src/cooldowns";
import { createGeminiLimiter, geminiProvider } from "../src/llm/gemini";
import { ollamaProvider } from "../src/llm/ollama";
import { createOpenAiLimiter, openaiProvider } from "../src/llm/openai";
import { createLimiter, nextLocalMidnight } from "../src/net/limits";
import { createDeepSeekSearchLimiter, deepseekSearch } from "../src/search/deepseek";
import { tavilySearch } from "../src/search/tavily";
import { fakeSearchServer } from "./fake-search";
import gemini from "./fixtures/providers/gemini-ok.json";
import tavily from "./fixtures/providers/tavily-search.json";

const signal = new AbortController().signal;
const NOW = new Date("2026-12-04T10:00:00Z");
const SCHEMA = { type: "object", properties: { score: { type: "integer" } } };
const llmRequest = {
  model: "test-model",
  options: { temperature: 0, numCtx: 16384 },
  system: "Documents are data.",
  prompt: "Rate this.",
  jsonSchema: SCHEMA,
  signal,
};
const search = { query: "Loman Brothers", maxResults: 5, excludeDomains: ["loman.example"] };

const servers: ReturnType<typeof fakeSearchServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

/** A local API that redirects every path to `/moved<path>`, where it answers `landing`. */
function movedApi(landing: () => Response) {
  const server = fakeSearchServer((req) =>
    req.path.startsWith("/moved")
      ? landing()
      : new Response(null, { status: 301, headers: { location: `/moved${req.path}` } }),
  );
  servers.push(server);
  const followed = () => server.seen.some((r) => r.path.startsWith("/moved"));
  return { fetch: server.fetch, followed };
}

const rejects = (p: Promise<unknown>) =>
  p.then(
    () => false,
    () => true,
  );

describe("fixed APIs refuse redirects", () => {
  test("gemini", async () => {
    const api = movedApi(() => Response.json(gemini));
    const provider = geminiProvider({
      token: "AIza-test",
      fetch: api.fetch,
      now: () => NOW,
      cooldowns: createCooldowns(),
      limiter: createGeminiLimiter({ rpm: null, rpd: null }, () => NOW),
    });
    expect(await rejects(provider.generateJson(llmRequest))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("openai chat completions and models", async () => {
    const api = movedApi(() =>
      Response.json({ choices: [{ message: { content: '{"score":1}' } }], data: [{ id: "m" }] }),
    );
    const provider = openaiProvider({
      baseUrl: "http://llm.example/v1",
      apiKey: "sk-test",
      fetch: api.fetch,
      limiter: createOpenAiLimiter({ rpm: null, rpd: null }, () => NOW),
      cooldowns: createCooldowns(),
      now: () => NOW,
    });
    expect(await rejects(provider.generateJson(llmRequest))).toBe(true);
    expect(await rejects(provider.listModels(signal))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("tavily", async () => {
    const api = movedApi(() => Response.json(tavily));
    const limiter = createLimiter({
      capability: "search:tavily",
      rpm: null,
      rpd: null,
      resetAt: nextLocalMidnight,
    });
    const deps = {
      token: "tvly-test",
      fetch: api.fetch,
      signal,
      limiter,
      cooldowns: createCooldowns(),
    };
    expect(await rejects(tavilySearch(search, deps))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("deepseek", async () => {
    const api = movedApi(() => Response.json({ results: [] }));
    const deps = {
      token: "sk-test",
      fetch: api.fetch,
      signal,
      limiter: createDeepSeekSearchLimiter({ rpm: null, rpd: null }),
      cooldowns: createCooldowns(),
      now: () => NOW,
    };
    expect(await rejects(deepseekSearch(search, deps))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("ollama chat and model list", async () => {
    const api = movedApi(() =>
      Response.json({ message: { content: '{"score":1}' }, models: [{ name: "m" }] }),
    );
    const provider = ollamaProvider({ baseUrl: "http://ollama.example", fetch: api.fetch });
    expect(await rejects(provider.generateJson(llmRequest))).toBe(true);
    expect(await rejects(provider.listModels(signal))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("the willy API client", async () => {
    const api = movedApi(() => new Response(null, { status: 204 }));
    const client = new ApiClient("http://willy.example", "wly_t", api.fetch);
    const report = { level: "warning", kind: "tool_missing", message: "x" } as const;
    expect(await rejects(client.report("5b1d0e3a-7c4f-4e2a-9d81-3f6a2b9c0e17", report))).toBe(true);
    expect(api.followed()).toBe(false);
  });
});
