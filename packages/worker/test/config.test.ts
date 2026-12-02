import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";

describe("loadConfig", () => {
  test("reads env with defaults", () => {
    const c = loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_CAPABILITIES: "llm:ollama, gpu" });
    expect(c).toMatchObject({ token: "t", capabilities: ["llm:ollama", "gpu"] });
  });

  test("requires a token", () => {
    expect(() => loadConfig({})).toThrow("WILLY_WORKER_TOKEN");
  });

  test("WILLY_CONCURRENCY is ignored", () => {
    const c = loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_CONCURRENCY: "abc" });
    expect(c).not.toHaveProperty("concurrency");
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
});
