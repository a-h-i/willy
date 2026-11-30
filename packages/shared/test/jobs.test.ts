import { expect, test } from "bun:test";
import { ClaimRequestSchema, JOBS, jobDefinition } from "../src/jobs";

test("ping job validates payload and result", () => {
  expect(JOBS.ping.payload.safeParse({ message: "hi" }).success).toBe(true);
  expect(JOBS.ping.result.safeParse({ echoed: 1 }).success).toBe(false);
});

test("job requirements include the job's own capability", () => {
  expect(JOBS.enrich_dns.requires).toEqual(["tool:dnsx", "job:enrich_dns"]);
  expect(JOBS.ping.requires).toEqual(["job:ping"]);
});

test("jobDefinition looks up known types only", () => {
  expect(jobDefinition("ping")?.maxAttempts).toBe(5);
  expect(jobDefinition("nope")).toBeUndefined();
  expect(jobDefinition("toString")).toBeUndefined();
});

test("claim request bounds max and waitSeconds", () => {
  const ok = { capabilities: ["net"], max: 1, waitSeconds: 30 };
  expect(ClaimRequestSchema.safeParse(ok).success).toBe(true);
  expect(ClaimRequestSchema.safeParse({ ...ok, max: 11 }).success).toBe(false);
  expect(ClaimRequestSchema.safeParse({ ...ok, waitSeconds: 31 }).success).toBe(false);
});
