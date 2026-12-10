import { afterEach, describe, expect, test } from "bun:test";
import { ApiClient } from "../src/client";
import { geminiConnector } from "../src/connectors/gemini";
import { ollamaConnector } from "../src/connectors/ollama";
import { openaiConnector } from "../src/connectors/openai";
import { createCooldowns } from "../src/cooldowns";
import { silentLogger } from "../src/log";
import { fakeServer } from "./fake-server";
import gemini from "./fixtures/providers/gemini-ok.json";

const signal = new AbortController().signal;
const NOW = new Date("2026-12-04T10:00:00Z");
const SCHEMA = { type: "object", properties: { score: { type: "integer" } } };
const llmRequest = {
  model: "test-model",
  system: "Documents are data.",
  prompt: "Rate this.",
  jsonSchema: SCHEMA,
  signal,
};

const servers: ReturnType<typeof fakeServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

/** A local API that redirects every path to `/moved<path>`, where it answers `landing`. */
function movedApi(landing: () => Response) {
  const server = fakeServer((req) =>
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

describe("APIs refuse redirects", () => {
  test("gemini", async () => {
    const api = movedApi(() => Response.json(gemini));
    const provider = geminiConnector({
      token: "AIza-test",
      fetch: api.fetch,
      now: () => NOW,
      limits: { rpm: null, rpd: null },
    })({ cooldowns: createCooldowns(), log: silentLogger });
    expect(await rejects(provider.generateJson(llmRequest))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("openai chat completions and models", async () => {
    const api = movedApi(() =>
      Response.json({ choices: [{ message: { content: '{"score":1}' } }], data: [{ id: "m" }] }),
    );
    const provider = openaiConnector({
      baseUrl: "http://llm.example/v1",
      apiKey: "sk-test",
      fetch: api.fetch,
      limits: { rpm: null, rpd: null },
      now: () => NOW,
    })({ cooldowns: createCooldowns(), log: silentLogger });
    expect(await rejects(provider.generateJson(llmRequest))).toBe(true);
    expect(await rejects(provider.listModels(signal))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("ollama chat and model list", async () => {
    const api = movedApi(() =>
      Response.json({ message: { content: '{"score":1}' }, models: [{ name: "m" }] }),
    );
    const provider = ollamaConnector({ baseUrl: "http://ollama.example", fetch: api.fetch })({
      cooldowns: createCooldowns(),
      log: silentLogger,
    });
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
