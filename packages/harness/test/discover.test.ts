import { describe, expect, test } from "bun:test";
import { anthropicConnector } from "../src/connectors/anthropic";
import { discoverLlm } from "../src/connectors/discover";
import { geminiConnector } from "../src/connectors/gemini";
import { deepseekConnector } from "../src/connectors/openai";
import { createCooldowns } from "../src/cooldowns";
import { silentLogger } from "../src/log";

describe("discoverLlm", () => {
  test("a :search capability is offered beside each model the connector can search with", async () => {
    const connector = {
      name: "anthropic",
      listModels: async () => ["claude-sonnet-5-5", "claude-haiku-5-5"],
      generateJson: async () => ({}),
      searchModels: (listed: string[]) => listed.filter((m) => m === "claude-sonnet-5-5"),
      search: async () => ({ text: "", sources: [] }),
    };
    const { capabilities, offers } = await discoverLlm([connector], new AbortController().signal);
    expect(capabilities).toEqual([
      "llm:anthropic:claude-sonnet-5-5",
      "llm:anthropic:claude-sonnet-5-5:search",
      "llm:anthropic:claude-haiku-5-5",
    ]);
    expect(offers.get("llm:anthropic:claude-sonnet-5-5:search")).toMatchObject({
      model: "claude-sonnet-5-5",
      search: true,
    });
    expect(offers.get("llm:anthropic:claude-sonnet-5-5")?.search).toBeUndefined();
  });

  test("a connector whose searchModels throws is reported unreachable and the others are offered", async () => {
    const broken = {
      name: "anthropic",
      listModels: async () => ["claude-sonnet-5-5"],
      generateJson: async () => ({}),
      searchModels: () => {
        throw new Error("boom");
      },
      search: async () => ({ text: "", sources: [] }),
    };
    const fine = { name: "gemini", listModels: async () => ["g"], generateJson: async () => ({}) };
    const { capabilities, problems } = await discoverLlm(
      [broken, fine],
      new AbortController().signal,
    );
    expect(capabilities).toEqual(["llm:gemini:g"]);
    expect(problems).toEqual([{ provider: "anthropic", kind: "llm_unreachable" }]);
  });

  test("a connector without search offers no :search capability", async () => {
    const connector = {
      name: "gemini",
      listModels: async () => ["g"],
      generateJson: async () => ({}),
    };
    const { capabilities } = await discoverLlm([connector], new AbortController().signal);
    expect(capabilities).toEqual(["llm:gemini:g"]);
  });

  test("a DeepSeek key announces llm:deepseek:<model> for each listed model, and :search for deepseek-flash", async () => {
    const provider = deepseekConnector({
      apiKey: "k",
      limits: { rpm: null, rpd: null },
      fetch: (async () =>
        Response.json({
          data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }],
        })) as unknown as typeof fetch,
    })({ cooldowns: createCooldowns(), log: silentLogger });
    const { capabilities } = await discoverLlm([provider], new AbortController().signal);
    expect(capabilities).toEqual([
      "llm:deepseek:deepseek-flash",
      "llm:deepseek:deepseek-flash:search",
      "llm:deepseek:deepseek-v4-pro",
    ]);
    expect(capabilities.some((c) => c.startsWith("llm:openai:"))).toBe(false);
  });

  test("an Anthropic key's structured-output models become llm:anthropic:<id>", async () => {
    const info = (id: string, structured: boolean) => ({
      type: "model",
      id,
      display_name: id,
      created_at: "2026-11-01T00:00:00Z",
      capabilities: {
        structured_outputs: { supported: structured },
        effort: { supported: true },
      },
    });
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          data: [info("claude-haiku-5-5", true), info("claude-2", false)],
          has_more: false,
          first_id: "claude-haiku-5-5",
          last_id: "claude-2",
        }),
    });
    try {
      const provider = anthropicConnector({
        apiKey: "k",
        baseURL: `http://127.0.0.1:${server.port}`,
        limits: { rpm: null, rpd: null },
      })({ cooldowns: createCooldowns(), log: silentLogger });
      expect(await discoverLlm([provider], new AbortController().signal)).toMatchObject({
        capabilities: ["llm:anthropic:claude-haiku-5-5"],
        problems: [],
      });
    } finally {
      server.stop(true);
    }
  });

  describe("a Gemini key", () => {
    const gemini = (fetch: typeof globalThis.fetch) =>
      geminiConnector({ token: "k", fetch, limits: { rpm: null, rpd: null } })({
        cooldowns: createCooldowns(),
        log: silentLogger,
      });

    test("a Gemini key's models become llm:gemini:<model> capabilities", async () => {
      const provider = gemini((async () =>
        Response.json({
          models: [
            {
              name: "models/gemini-3.5-flash-lite",
              supportedGenerationMethods: ["generateContent"],
            },
            { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
          ],
        })) as unknown as typeof fetch);
      expect(await discoverLlm([provider], new AbortController().signal)).toMatchObject({
        capabilities: ["llm:gemini:gemini-3.5-flash-lite"],
        problems: [],
      });
    });

    test("a rejected key files a llm_key_rejected problem", async () => {
      const provider = gemini((async () =>
        Response.json(
          { error: { status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } },
          { status: 400 },
        )) as unknown as typeof fetch);
      expect(await discoverLlm([provider], new AbortController().signal)).toMatchObject({
        capabilities: [],
        problems: [{ provider: "gemini", kind: "llm_key_rejected" }],
      });
    });
  });
});
