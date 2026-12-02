import { expect, test } from "bun:test";
import { SignalSchema } from "../src/signals";

const base = {
  step: "dns",
  url: "https://example.com",
  observedAt: "2026-01-01T00:00:00.000Z",
  strength: "strong",
};

test("signal union accepts a valid signal", () => {
  expect(
    SignalSchema.safeParse({ ...base, type: "mx_provider", value: { provider: "google" } }).success,
  ).toBe(true);
});

test("signal union rejects unknown type and wrong value shape", () => {
  expect(SignalSchema.safeParse({ ...base, type: "nope", value: {} }).success).toBe(false);
  expect(
    SignalSchema.safeParse({ ...base, type: "mx_provider", value: { vendor: "x" } }).success,
  ).toBe(false);
  expect(
    SignalSchema.safeParse({
      ...base,
      type: "job_post",
      value: { board: "indeed", title: "t", keywords: [] },
    }).success,
  ).toBe(false);
});

const factBase = { ...base, step: "facts", strength: "medium" };
const provenance = { provider: "wikidata", sources: ["https://www.wikidata.org/wiki/Q1"] };

test("each fact, leader and post signal parses", () => {
  const values = [
    ["team_size", { count: 2000, min: 1001, max: 5000, asOf: "2025-06-01", ...provenance }],
    ["headquarters", { country: "PT", city: "Lisbon", ...provenance }],
    ["founded", { year: 2019, ...provenance }],
    ["leader", { name: "Ada Lovelace", role: "founder", ...provenance }],
    [
      "post",
      { platform: "hn", title: "Launch", role: "unknown", publishedAt: "2026-11-01T00:00:00.000Z" },
    ],
  ] as const;
  for (const [type, value] of values) {
    expect(SignalSchema.safeParse({ ...factBase, type, value }).success).toBe(true);
  }
});

test("a team size of 0, a lower-case country and zero or six sources are refused", () => {
  const parse = (type: string, value: object) =>
    SignalSchema.safeParse({ ...factBase, type, value }).success;
  expect(parse("team_size", { count: 0, ...provenance })).toBe(false);
  expect(parse("headquarters", { country: "pt", ...provenance })).toBe(false);
  expect(parse("founded", { year: 2019, provider: "wikidata", sources: [] })).toBe(false);
  expect(
    parse("founded", {
      year: 2019,
      provider: "wikidata",
      sources: Array(6).fill("https://a.example"),
    }),
  ).toBe(false);
  expect(parse("founded", { year: 1799, ...provenance })).toBe(false);
});
