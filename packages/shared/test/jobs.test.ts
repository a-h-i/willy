import { expect, test } from "bun:test";
import { JOBS, jobDefinition } from "../src/jobs";

test("ping job validates payload and result", () => {
  expect(JOBS.ping.payload.safeParse({ message: "hi" }).success).toBe(true);
  expect(JOBS.ping.result.safeParse({ echoed: 1 }).success).toBe(false);
});

test("job requirements include the job's own capability", () => {
  expect(JOBS.ping.requires).toEqual(["job:ping"]);
});

test("jobDefinition looks up known types only", () => {
  expect(jobDefinition("ping")?.maxAttempts).toBe(5);
  expect(jobDefinition("enrich_dns")).toBeUndefined();
  expect(jobDefinition("toString")).toBeUndefined();
});

test("step job takes a step payload and result and requires only what its enqueue adds", () => {
  const call = { kind: "tool", tool: "httpx", input: {} };
  const payload = { runId: crypto.randomUUID(), nodeId: "fetch", call };
  expect(JOBS.step.payload.safeParse(payload).success).toBe(true);
  expect(JOBS.step.result.safeParse({ findings: [] }).success).toBe(true);
  expect(JOBS.step.requires).toEqual([]);
  expect(JOBS.step.maxAttempts).toBe(3);
});
