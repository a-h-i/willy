import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createCooldowns } from "../src/cooldowns";
import { discoverLlm } from "../src/llm/capabilities";
import { createOpenAiLimiter, openaiProvider } from "../src/llm/openai";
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
  test("a search model is announced beside its plain capability", async () => {
    const provider = openaiProvider({
      baseUrl: "https://api.deepseek.com",
      apiKey: "k",
      limiter: createOpenAiLimiter({ rpm: null, rpd: null }),
      cooldowns: createCooldowns(),
      fetch: (async () =>
        Response.json({
          data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }],
        })) as unknown as typeof fetch,
    });
    const { capabilities } = await discoverLlm([provider], new AbortController().signal);
    expect(capabilities).toEqual([
      "llm:openai:deepseek-flash",
      "llm:openai:deepseek-flash:search",
      "llm:openai:deepseek-v4-pro",
    ]);
  });
});
