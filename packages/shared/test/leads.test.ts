import { expect, test } from "bun:test";
import { READY_FILTER_MAX, ReadyQuerySchema, readyQueryParams } from "../src/leads";

test("Ready query params parse back to the same query", () => {
  const q = { q: "acme", sources: [crypto.randomUUID()] };
  const parsed = ReadyQuerySchema.parse(readyQueryParams(q));
  expect(parsed).toEqual(q);
});

test("an empty Ready query has no params and parses to nothing set", () => {
  expect(readyQueryParams({})).toEqual({});
  expect(ReadyQuerySchema.parse({ q: "  ", sources: "" })).toEqual({});
});

test("more than READY_FILTER_MAX sources is refused", () => {
  const sources = Array.from({ length: READY_FILTER_MAX + 1 }, () => crypto.randomUUID()).join(",");
  expect(ReadyQuerySchema.safeParse({ sources }).success).toBe(false);
});
