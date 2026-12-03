import { expect, test } from "bun:test";
import type { z } from "zod";
import {
  RankingWeightsSchema,
  READY_FILTER_MAX,
  ReadyQuerySchema,
  readyQueryParams,
} from "../src/leads";

test("ranking weights default and have typed inputs", () => {
  const input: z.input<typeof RankingWeightsSchema> = { qualifyCutoff: 60 };
  // @ts-expect-error region weights are numbers, not unknown
  const bad: z.input<typeof RankingWeightsSchema> = { regions: { europe: "high" } };
  expect(bad).toBeDefined();
  const parsed = RankingWeightsSchema.parse({ ...input });
  expect(parsed.qualifyCutoff).toBe(60);
  expect(parsed.regions.us_canada).toBe(0.8);
  expect(parsed.teamSize["201+"]).toBe(1);
  expect(RankingWeightsSchema.safeParse({ regions: { europe: 2 } }).success).toBe(false);
});

test("Ready query params parse back to the same query", () => {
  const q = { q: "acme", services: ["devops", "web"], sources: [crypto.randomUUID()] };
  const parsed = ReadyQuerySchema.parse(readyQueryParams(q));
  expect(parsed).toEqual(q);
});

test("an empty Ready query has no params and parses to nothing set", () => {
  expect(readyQueryParams({})).toEqual({});
  expect(ReadyQuerySchema.parse({ q: "  ", services: "", sources: "" })).toEqual({});
});

test("more than READY_FILTER_MAX services is refused", () => {
  const services = Array.from({ length: READY_FILTER_MAX + 1 }, (_, i) => `s${i}`).join(",");
  expect(ReadyQuerySchema.safeParse({ services }).success).toBe(false);
});
