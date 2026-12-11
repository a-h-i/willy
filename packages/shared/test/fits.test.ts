import { describe, expect, test } from "bun:test";
import { FitValueSchema, fitScore } from "../src";

describe("fitScore", () => {
  test("is the ratings' points as a share of all strong, rounded", () => {
    expect(fitScore(["strong", "strong"])).toBe(100);
    expect(fitScore(["strong", "none"])).toBe(50);
    expect(fitScore(["weak", "partial", "none"])).toBe(33);
    expect(fitScore(["none"])).toBe(0);
  });

  test("is 0 without ratings", () => {
    expect(fitScore([])).toBe(0);
  });
});

describe("FitValueSchema", () => {
  const base = {
    service: "audit",
    url: "https://acme.example",
    rationale: [{ text: "Runs its own servers", citations: ["0123456789ab"] }],
    disqualifiers: [],
  };

  test("takes ratings by target key or a score", () => {
    expect(
      FitValueSchema.safeParse({
        ...base,
        ratings: { t1: { evidence: "strong", citations: ["0123456789ab"] } },
      }).success,
    ).toBe(true);
    expect(FitValueSchema.safeParse({ ...base, score: 70 }).success).toBe(true);
  });

  test("refuses an unknown rating level and a score over 100", () => {
    expect(
      FitValueSchema.safeParse({ ...base, ratings: { t1: { evidence: "huge", citations: [] } } })
        .success,
    ).toBe(false);
    expect(FitValueSchema.safeParse({ ...base, score: 101 }).success).toBe(false);
  });
});
