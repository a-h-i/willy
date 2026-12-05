import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createCooldowns } from "../src/cooldowns";
import { anthropicProvider, createAnthropicLimiter } from "../src/llm/anthropic";
import { discoverLlm } from "../src/llm/capabilities";
import { createGeminiLimiter, geminiProvider } from "../src/llm/gemini";
import { createOpenAiLimiter, deepseekProvider } from "../src/llm/openai";
import { discoverTools } from "../src/tools/discover";

const fixtures = join(import.meta.dir, "fixtures");

describe("discoverTools", () => {
  test("lists only tools found on PATH, plus net", async () => {
    const { capabilities, missing } = await discoverTools({ PATH: join(fixtures, "bin") });
    expect(capabilities).toEqual(["tool:dnsx", "net"]);
    expect(missing).toEqual(["httpx", "subfinder", "willy-trafilatura"]);
  });

  test("a tool that is not ProjectDiscovery's httpx is not advertised", async () => {
    const { capabilities, missing } = await discoverTools({ PATH: join(fixtures, "pybin") });
    expect(capabilities).toEqual(["net"]);
    expect(missing).toContain("httpx");
  });

  test("a github token adds cred:github", async () => {
    const { capabilities } = await discoverTools({ PATH: "", WILLY_GITHUB_TOKEN: "t" });
    expect(capabilities).toEqual(["cred:github", "net"]);
  });
});

describe("discoverLlm", () => {
  test("a DeepSeek key announces llm:deepseek:<model> and the :search beside deepseek-flash", async () => {
    const provider = deepseekProvider({
      apiKey: "k",
      limiter: createOpenAiLimiter({ rpm: null, rpd: null }, undefined, "llm:deepseek"),
      cooldowns: createCooldowns(),
      fetch: (async () =>
        Response.json({
          data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }],
        })) as unknown as typeof fetch,
    });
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
      const provider = anthropicProvider({
        apiKey: "k",
        baseURL: `http://127.0.0.1:${server.port}`,
        limiter: createAnthropicLimiter({ rpm: null, rpd: null }),
        cooldowns: createCooldowns(),
      });
      expect(await discoverLlm([provider], new AbortController().signal)).toEqual({
        capabilities: ["llm:anthropic:claude-haiku-5-5"],
        problems: [],
      });
    } finally {
      server.stop(true);
    }
  });

  test("anthropic offers :search only beside claude-opus-5-5 and claude-sonnet-5-5, dated ids included", async () => {
    const ids = ["claude-opus-5-5", "claude-sonnet-5-5-20261101", "claude-haiku-5-5"];
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          data: ids.map((id) => ({
            type: "model",
            id,
            display_name: id,
            created_at: "2026-11-01T00:00:00Z",
            capabilities: { structured_outputs: { supported: true }, effort: { supported: true } },
          })),
          has_more: false,
          first_id: ids[0],
          last_id: ids.at(-1),
        }),
    });
    try {
      const provider = anthropicProvider({
        apiKey: "k",
        baseURL: `http://127.0.0.1:${server.port}`,
        limiter: createAnthropicLimiter({ rpm: null, rpd: null }),
        cooldowns: createCooldowns(),
      });
      expect((await discoverLlm([provider], new AbortController().signal)).capabilities).toEqual([
        "llm:anthropic:claude-opus-5-5",
        "llm:anthropic:claude-opus-5-5:search",
        "llm:anthropic:claude-sonnet-5-5-20261101",
        "llm:anthropic:claude-sonnet-5-5-20261101:search",
        "llm:anthropic:claude-haiku-5-5",
      ]);
    } finally {
      server.stop(true);
    }
  });

  describe("a Gemini key", () => {
    const gemini = (fetch: typeof globalThis.fetch) =>
      geminiProvider({
        token: "k",
        fetch,
        cooldowns: createCooldowns(),
        limiter: createGeminiLimiter({ rpm: null, rpd: null }),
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
      expect(await discoverLlm([provider], new AbortController().signal)).toEqual({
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
      expect(await discoverLlm([provider], new AbortController().signal)).toEqual({
        capabilities: [],
        problems: [{ provider: "gemini", kind: "llm_key_rejected" }],
      });
    });
  });
});
