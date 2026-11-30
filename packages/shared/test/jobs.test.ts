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

test("enrichment results cap pages and signals", () => {
  const page = { url: "https://acme.com/", kind: "home", text: "" };
  const result = (pages: number) => ({
    signals: [],
    pages: Array.from({ length: pages }, () => page),
    links: { careers: [], github: [] },
  });
  expect(JOBS.enrich_pages.result.safeParse(result(10)).success).toBe(true);
  expect(JOBS.enrich_pages.result.safeParse(result(11)).success).toBe(false);
  const signal = {
    type: "tech",
    step: "dns",
    url: "https://acme.com",
    observedAt: "2026-12-01T09:00:00.000Z",
    strength: "weak",
    value: { name: "x" },
  };
  const signals = (n: number) => ({ signals: Array.from({ length: n }, () => signal) });
  expect(JOBS.enrich_dns.result.safeParse(signals(500)).success).toBe(true);
  expect(JOBS.enrich_dns.result.safeParse(signals(501)).success).toBe(false);
});
