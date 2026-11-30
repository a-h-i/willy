import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";

describe("loadConfig", () => {
  test("reads env with defaults", () => {
    const c = loadConfig({ WILLY_WORKER_TOKEN: "t", WILLY_CAPABILITIES: "llm:ollama, gpu" });
    expect(c).toMatchObject({ token: "t", capabilities: ["llm:ollama", "gpu"], concurrency: 2 });
    expect(c.leaseHeartbeatSeconds).toBe(20);
  });

  test("requires a token", () => {
    expect(() => loadConfig({})).toThrow("WILLY_WORKER_TOKEN");
  });
});
