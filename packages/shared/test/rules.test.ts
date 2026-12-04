import { expect, test } from "bun:test";
import { RuleEffectSchema, SignalTestSchema } from "../src/rules";
import { ServiceSchema, ServicesBundleSchema } from "../src/services";

const rule = (id: string) => ({
  kind: "fact" as const,
  id,
  label: "Small team",
  expr: "teamSize < 20",
  effect: { points: 10 },
});

const service = {
  slug: "aa",
  name: "A",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 1,
  active: true,
};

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

test("service rules reject duplicate ids", () => {
  expect(ServiceSchema.safeParse({ ...service, rules: [rule("a"), rule("b")] }).success).toBe(true);
  expect(ServiceSchema.safeParse({ ...service, rules: [rule("a"), rule("a")] }).success).toBe(
    false,
  );
});

test("v1 bundle parses with empty rules and threshold 25", () => {
  const parsed = ServicesBundleSchema.parse({
    kind: "willy.services",
    version: 1,
    exportedAt: new Date().toISOString(),
    services: [service],
  });
  expect(parsed.services[0]).toMatchObject({ rules: [], llmThreshold: 25 });
});

test("a rank effect is a factor strictly between 0 and 1", () => {
  expect(RuleEffectSchema.safeParse({ rank: 0.8 }).success).toBe(true);
  for (const rank of [0, 1, 1.2]) {
    expect(RuleEffectSchema.safeParse({ rank }).success).toBe(false);
  }
  expect(RuleEffectSchema.safeParse({ rank: 0.8, points: 5 }).success).toBe(false);
});
