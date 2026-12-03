import { z } from "zod";
import { numberBetween } from "./numbers";
import { EnrichStepSchema } from "./signals";

export const RuleEffectSchema = z.union([
  z.strictObject({ points: numberBetween(1, 100, { whole: true }) }),
  z.strictObject({ disqualify: z.literal(true) }),
]);
export type RuleEffect = z.infer<typeof RuleEffectSchema>;

const signalTests = {
  exists: { op: z.literal("exists") },
  missing: { op: z.literal("missing"), steps: z.array(EnrichStepSchema).min(1) },
  atLeast: { op: z.literal("atLeast"), n: numberBetween(2, 50, { whole: true }) },
};

export const SignalTestSchema = z.discriminatedUnion("op", [
  z.object(signalTests.exists),
  z.object(signalTests.missing),
  z.object(signalTests.atLeast),
]);
export type SignalTest = z.infer<typeof SignalTestSchema>;

const ruleBase = {
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  label: z.string().min(1).max(120),
  effect: RuleEffectSchema,
};

const signalRule = { ...ruleBase, kind: z.literal("signal"), filter: z.string().min(1).max(2000) };
const factRule = { ...ruleBase, kind: z.literal("fact"), expr: z.string().min(1).max(2000) };

export const RuleSchema = z.discriminatedUnion("kind", [
  z.object({ ...signalRule, test: SignalTestSchema }),
  z.object(factRule),
]);

/** A rule that refuses unknown keys at every level, for agent input. */
export const StrictRuleSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...signalRule,
    test: z.discriminatedUnion("op", [
      z.strictObject(signalTests.exists),
      z.strictObject(signalTests.missing),
      z.strictObject(signalTests.atLeast),
    ]),
  }),
  z.strictObject(factRule),
]);
export type Rule = z.infer<typeof RuleSchema>;
export type SignalRule = Extract<Rule, { kind: "signal" }>;
export type FactRule = Extract<Rule, { kind: "fact" }>;

export const RuleMatchSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  points: z.number().nullable(),
  disqualify: z.boolean(),
  signalKeys: z.array(z.string()),
  checked: z.array(z.object({ step: EnrichStepSchema, at: z.string() })),
});
export type RuleMatch = z.infer<typeof RuleMatchSchema>;

export const RuleMissReasonSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("fact"), known: z.boolean() }),
  z.object({ kind: z.literal("short"), needed: z.number(), signalKeys: z.array(z.string()) }),
  z.object({ kind: z.literal("present"), signalKeys: z.array(z.string()) }),
  z.object({ kind: z.literal("pending"), steps: z.array(EnrichStepSchema) }),
]);
export type RuleMissReason = z.infer<typeof RuleMissReasonSchema>;

export const RuleMissSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  points: z.number().nullable(),
  disqualify: z.boolean(),
  reason: RuleMissReasonSchema,
});
export type RuleMiss = z.infer<typeof RuleMissSchema>;

export const ServiceEvaluationSchema = z.object({
  score: z.number(),
  passed: z.boolean(),
  disqualified: z.boolean(),
  matches: z.array(RuleMatchSchema),
  misses: z.array(RuleMissSchema).default([]),
});
export type ServiceEvaluation = z.infer<typeof ServiceEvaluationSchema>;
