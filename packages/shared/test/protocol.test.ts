import { expect, test } from "bun:test";
import { IdentifyRequestSchema } from "../src/protocol";

const identify = {
  protocolVersion: 1,
  buildVersion: "0.1.0",
  instance: "singleman-box:4242",
  capabilities: ["net", "tool:httpx", "job:ping", "llm:ollama:qwen3:14b", "cred:github"],
  lanes: [
    { lane: "deterministic", limit: 10, capabilities: ["net", "tool:httpx", "job:ping"] },
    { lane: "local_llm", limit: 1, capabilities: ["llm:ollama:qwen3:14b"] },
    { lane: "remote_llm", limit: 0, capabilities: [] },
    { lane: "metered_api", limit: 4, capabilities: ["cred:github"] },
  ],
  prompts: [{ task: "qualify", version: "qualify-v2", template: "Score {{company}}." }],
};

test("IdentifyRequestSchema accepts the spec's example shape", () => {
  expect(IdentifyRequestSchema.parse(identify)).toEqual(identify);
});

test("IdentifyRequestSchema accepts a job: type not in JOBS", () => {
  const newer = {
    ...identify,
    capabilities: [...identify.capabilities, "job:enrich_future"],
    lanes: [{ lane: "deterministic", limit: 10, capabilities: ["job:enrich_future"] }],
  };
  expect(IdentifyRequestSchema.safeParse(newer).success).toBe(true);
});
