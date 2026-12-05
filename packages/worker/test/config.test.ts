import { describe, expect, test } from "bun:test";
import { configWarnings, loadConfig } from "../src/config";

describe("loadConfig", () => {
  test("reads env with defaults", () => {
    const c = loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_CAPABILITIES: "llm:ollama, gpu" });
    expect(c).toMatchObject({ token: "t", capabilities: ["llm:ollama", "gpu"] });
  });

  test("requires a token", () => {
    expect(() => loadConfig({})).toThrow("WILLY_WORKER_TOKEN");
  });

  test("WILLY_CONCURRENCY is ignored", () => {
    expect(() => loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_CONCURRENCY: "abc" })).not.toThrow();
  });

  test("loadConfig reads the four lane variables", () => {
    const c = loadConfig({
      WILLY_WORKER_TOKEN: "t",
      WILLY_WORKER_DETERMINISTIC_MAX_PARALLEL: "3",
      WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL: "0",
      WILLY_WORKER_REMOTE_LLM_MAX_PARALLEL: "-1",
      WILLY_WORKER_METERED_API_MAX_PARALLEL: "700",
    });
    expect(c.lanes).toEqual({ deterministic: 3, local_llm: 0, remote_llm: 500, metered_api: 700 });
  });

  test("without WILLY_DEEPSEEK_API_TOKEN deepseek is null", () => {
    expect(
      loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_DEEPSEEK_SEARCH_RPM: "10" }).deepseek,
    ).toBeNull();
  });

  test("reads the DeepSeek token and its search limits", () => {
    const c = loadConfig({
      WILLY_WORKER_TOKEN: "t",
      WILLY_DEEPSEEK_API_TOKEN: "sk-x",
      WILLY_DEEPSEEK_SEARCH_RPM: "30",
      WILLY_DEEPSEEK_SEARCH_RPD: "1000",
    });
    expect(c.deepseek).toEqual({
      token: "sk-x",
      search: { rpm: 30, rpd: 1000 },
      models: { rpm: null, rpd: null },
    });
  });

  test("WILLY_DEEPSEEK_API_TOKEN configures search and models; WILLY_DEEPSEEK_RPM and RPD are read and must be positive integers", () => {
    const env = {
      WILLY_WORKER_TOKEN: "t",
      WILLY_DEEPSEEK_API_TOKEN: "sk-x",
      WILLY_DEEPSEEK_SEARCH_RPM: "5",
      WILLY_DEEPSEEK_SEARCH_RPD: "100",
    };
    const c = loadConfig({ ...env, WILLY_DEEPSEEK_RPM: "30", WILLY_DEEPSEEK_RPD: "2000" });
    expect(c.deepseek?.models).toEqual({ rpm: 30, rpd: 2000 });
    expect(c.deepseek?.search).toEqual({ rpm: 5, rpd: 100 });
    expect(() => loadConfig({ ...env, WILLY_DEEPSEEK_RPM: "0" })).toThrow(
      "WILLY_DEEPSEEK_RPM must be a positive integer",
    );
    expect(() => loadConfig({ ...env, WILLY_DEEPSEEK_RPD: "0" })).toThrow(
      "WILLY_DEEPSEEK_RPD must be a positive integer",
    );
  });

  test("WILLY_ANTHROPIC_API_TOKEN turns anthropic on; RPM and RPD are read and must be positive; unset is null", () => {
    expect(loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_ANTHROPIC_RPM: "10" }).anthropic).toBeNull();
    const env = { WILLY_WORKER_TOKEN: "t", WILLY_ANTHROPIC_API_TOKEN: " sk-ant-x " };
    expect(loadConfig(env).anthropic).toEqual({ token: "sk-ant-x", rpm: null, rpd: null });
    expect(
      loadConfig({ ...env, WILLY_ANTHROPIC_RPM: "50", WILLY_ANTHROPIC_RPD: "4000" }).anthropic,
    ).toEqual({ token: "sk-ant-x", rpm: 50, rpd: 4000 });
    expect(() => loadConfig({ ...env, WILLY_ANTHROPIC_RPM: "0" })).toThrow(
      "WILLY_ANTHROPIC_RPM must be a positive integer",
    );
    expect(() => loadConfig({ ...env, WILLY_ANTHROPIC_RPD: "-3" })).toThrow(
      "WILLY_ANTHROPIC_RPD must be a positive integer",
    );
  });

  test("ANTHROPIC_CUSTOM_HEADERS beside an Anthropic key gives one warning without its value", () => {
    const env = { WILLY_WORKER_TOKEN: "t", ANTHROPIC_CUSTOM_HEADERS: "x-api-key: sk-ant-leak" };
    const warnings = configWarnings(
      loadConfig({ ...env, WILLY_ANTHROPIC_API_TOKEN: "sk-ant-x" }),
      env,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ANTHROPIC_CUSTOM_HEADERS");
    expect(warnings[0]).not.toContain("sk-ant-leak");
    expect(configWarnings(loadConfig(env), env)).toEqual([]);
    expect(
      configWarnings(loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_ANTHROPIC_API_TOKEN: "k" }), {}),
    ).toEqual([]);
  });

  test("an OpenAI base URL on api.deepseek.com gives one warning naming WILLY_DEEPSEEK_API_TOKEN; another host gives none", () => {
    const on = (baseUrl: string) =>
      configWarnings(
        loadConfig({
          WILLY_WORKER_TOKEN: "t",
          WILLY_OPENAI_BASE_URL: baseUrl,
          WILLY_OPENAI_API_TOKEN: "sk-x",
        }),
      );
    const warnings = on("https://api.deepseek.com/v1");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("WILLY_DEEPSEEK_API_TOKEN");
    expect(on("https://openrouter.ai/api/v1")).toEqual([]);
    expect(configWarnings(loadConfig({ WILLY_WORKER_TOKEN: "t" }))).toEqual([]);
  });

  test("an OpenAI base URL on api.deepseek.com gives no warning once WILLY_DEEPSEEK_API_TOKEN is set", () => {
    const config = loadConfig({
      WILLY_WORKER_TOKEN: "t",
      WILLY_OPENAI_BASE_URL: "https://api.deepseek.com/v1",
      WILLY_OPENAI_API_TOKEN: "sk-x",
      WILLY_DEEPSEEK_API_TOKEN: "sk-x",
    });
    expect(configWarnings(config)).toEqual([]);
  });

  test("a WILLY_DEEPSEEK_SEARCH_RPM of 0 is refused", () => {
    expect(() =>
      loadConfig({
        WILLY_WORKER_TOKEN: "t",
        WILLY_DEEPSEEK_API_TOKEN: "sk-x",
        WILLY_DEEPSEEK_SEARCH_RPM: "0",
      }),
    ).toThrow("WILLY_DEEPSEEK_SEARCH_RPM must be a positive integer");
  });

  test("without WILLY_TAVILY_API_TOKEN tavily is null", () => {
    expect(loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_TAVILY_RPM: "10" }).tavily).toBeNull();
  });

  test("reads the Tavily token and its local limits", () => {
    const c = loadConfig({
      WILLY_WORKER_TOKEN: "t",
      WILLY_TAVILY_API_TOKEN: "tvly-x",
      WILLY_TAVILY_RPM: "20",
      WILLY_TAVILY_RPD: "",
    });
    expect(c.tavily).toEqual({ token: "tvly-x", rpm: 20, rpd: null });
  });

  test("without WILLY_GEMINI_API_TOKEN gemini is null", () => {
    expect(loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_GEMINI_RPM: "10" }).gemini).toBeNull();
  });

  test("reads the Gemini token and its local limits", () => {
    const c = loadConfig({
      WILLY_WORKER_TOKEN: "t",
      WILLY_GEMINI_API_TOKEN: "AIza-x",
      WILLY_GEMINI_RPM: "5",
      WILLY_GEMINI_RPD: "100",
    });
    expect(c.gemini).toEqual({ token: "AIza-x", rpm: 5, rpd: 100 });
  });

  test.each([
    ["WILLY_GEMINI_RPM", "0"],
    ["WILLY_GEMINI_RPD", "1.5"],
  ])("%s=%s stops the worker", (name, value) => {
    expect(() =>
      loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_GEMINI_API_TOKEN: "AIza-x", [name]: value }),
    ).toThrow(name);
  });

  test.each([
    ["WILLY_TAVILY_RPM", "abc"],
    ["WILLY_TAVILY_RPM", "0"],
    ["WILLY_TAVILY_RPD", "1.5"],
  ])("%s=%s stops the worker", (name, value) => {
    expect(() =>
      loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_TAVILY_API_TOKEN: "tvly-x", [name]: value }),
    ).toThrow(name);
  });

  test("WILLY_WORKER_EMBED=1 declares the embed capability and unset declares none", () => {
    const on = loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_WORKER_EMBED: "1" });
    expect(on.embed).toBe(true);
    expect(on.capabilities).toContain("embed:potion-multilingual-128m:73908c3438cf");
    const off = loadConfig({ WILLY_WORKER_TOKEN: "t" });
    expect(off.embed).toBe(false);
    expect(off.capabilities).toEqual([]);
    expect(loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_WORKER_EMBED: "0" }).embed).toBe(false);
  });

  test("a WILLY_WORKER_EMBED other than 0 or 1 is refused", () => {
    for (const value of ["true", "yes", "2"]) {
      expect(() => loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_WORKER_EMBED: value })).toThrow(
        "WILLY_WORKER_EMBED must be 0 or 1",
      );
    }
  });

  test("the cache dir defaults under XDG_CACHE_HOME", () => {
    const base = { WILLY_WORKER_TOKEN: "t" };
    expect(loadConfig({ ...base, XDG_CACHE_HOME: "/x/cache" }).cacheDir).toBe("/x/cache/willy");
    expect(loadConfig({ ...base, HOME: "/home/u" }).cacheDir).toBe("/home/u/.cache/willy");
    expect(loadConfig({ ...base, WILLY_WORKER_CACHE_DIR: "/y" }).cacheDir).toBe("/y");
  });

  test("WILLY_OPENAI_BASE_URL and WILLY_OPENAI_API_TOKEN give an openai config with no limits by default", () => {
    const c = loadConfig({
      WILLY_WORKER_TOKEN: "t",
      WILLY_OPENAI_BASE_URL: "https://api.deepseek.com/",
      WILLY_OPENAI_API_TOKEN: "sk-test",
    });
    expect(c.openai).toEqual({
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-test",
      rpm: null,
      rpd: null,
    });
  });

  test("WILLY_OPENAI_RPM and WILLY_OPENAI_RPD are read and must be positive integers", () => {
    const base = {
      WILLY_WORKER_TOKEN: "t",
      WILLY_OPENAI_BASE_URL: "https://api.deepseek.com",
      WILLY_OPENAI_API_TOKEN: "sk-test",
    };
    const c = loadConfig({ ...base, WILLY_OPENAI_RPM: "5", WILLY_OPENAI_RPD: "100" });
    expect(c.openai).toMatchObject({ rpm: 5, rpd: 100 });
    expect(() => loadConfig({ ...base, WILLY_OPENAI_RPM: "0" })).toThrow("WILLY_OPENAI_RPM");
    expect(() => loadConfig({ ...base, WILLY_OPENAI_RPD: "1.5" })).toThrow("WILLY_OPENAI_RPD");
  });

  test("an openai base URL without a key, or a key without a base URL, refuses to start", () => {
    expect(() =>
      loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_OPENAI_BASE_URL: "https://api.deepseek.com" }),
    ).toThrow("WILLY_OPENAI_API_TOKEN");
    expect(() =>
      loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_OPENAI_API_TOKEN: "sk-test" }),
    ).toThrow("WILLY_OPENAI_BASE_URL");
    expect(() =>
      loadConfig({
        WILLY_WORKER_TOKEN: "t",
        WILLY_OPENAI_BASE_URL: "ftp://x",
        WILLY_OPENAI_API_TOKEN: "sk-test",
      }),
    ).toThrow("WILLY_OPENAI_BASE_URL");
    expect(loadConfig({ WILLY_WORKER_TOKEN: "t" }).openai).toBeNull();
  });
});
