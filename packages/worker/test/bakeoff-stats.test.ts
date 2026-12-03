import { describe, expect, test } from "bun:test";
import { agreement, largestShare, proposeCutoff, spearman } from "../src/bakeoff/stats";

describe("bake-off statistics", () => {
  test("spearman of identical orders is 1, of reversed orders -1, and ties take average ranks", () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1, 10);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 10);
    expect(spearman([1, 2, 2, 3], [1, 2, 3, 4])).toBeCloseTo(0.949, 3);
  });

  test("spearman of a constant series is 0", () => {
    expect(spearman([5, 5, 5], [1, 2, 3])).toBe(0);
  });

  test("agreement of [a,b,c] and [a,x,c] is 2/3", () => {
    expect(agreement(["a", "b", "c"], ["a", "x", "c"])).toBeCloseTo(2 / 3, 10);
  });

  test("largestShare of 0,30,30,30,60 is 30 at 0.6", () => {
    expect(largestShare([0, 30, 30, 30, 60])).toEqual({ value: 30, share: 0.6 });
  });

  test("proposeCutoff leaves about the ready share of scores at or above it", () => {
    const scores = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(proposeCutoff(scores, 0.3)).toBe(80);
    expect(proposeCutoff(scores, 1)).toBe(10);
    expect(proposeCutoff(scores, 0.7)).toBe(40);
  });
});
