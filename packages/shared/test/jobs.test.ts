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
