import { expect, test } from "bun:test";
import { RuleEffectSchema, SignalTestSchema } from "../src/rules";

test("rule effect rejects points and disqualify together", () => {
  expect(RuleEffectSchema.safeParse({ points: 5, disqualify: true }).success).toBe(false);
  expect(RuleEffectSchema.safeParse({ points: 5 }).success).toBe(true);
  expect(RuleEffectSchema.safeParse({ disqualify: true }).success).toBe(true);
});

test("atLeast needs n of at least 2", () => {
  expect(SignalTestSchema.safeParse({ op: "atLeast", n: 1 }).success).toBe(false);
  expect(SignalTestSchema.safeParse({ op: "atLeast", n: 2 }).success).toBe(true);
});

test("missing needs at least one step", () => {
  expect(SignalTestSchema.safeParse({ op: "missing", steps: [] }).success).toBe(false);
  expect(SignalTestSchema.safeParse({ op: "missing", steps: ["jobs"] }).success).toBe(true);
});

test("a rank effect is a factor strictly between 0 and 1", () => {
  expect(RuleEffectSchema.safeParse({ rank: 0.8 }).success).toBe(true);
  for (const rank of [0, 1, 1.2]) {
    expect(RuleEffectSchema.safeParse({ rank }).success).toBe(false);
  }
  expect(RuleEffectSchema.safeParse({ rank: 0.8, points: 5 }).success).toBe(false);
});
