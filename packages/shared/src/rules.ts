import { z } from "zod";
import { numberBetween } from "./numbers";
import { EnrichStepSchema } from "./signals";

const rankError = "Use a number above 0 and below 1";

export const RuleEffectSchema = z
  .union([
    z.strictObject({
      points: numberBetween(1, 100, { whole: true }).describe(
        "points the rule adds to the service's rule score when it matches",
      ),
    }),
    z.strictObject({
      disqualify: z
        .literal(true)
        .describe("true makes the service fail for the company whenever the rule matches"),
    }),
    z.strictObject({
      rank: z
        .number({ error: rankError })
        .gt(0, { error: rankError })
        .lt(1, { error: rankError })
        .describe(
          "multiplies the lead score when the rule matches; lowers rank without changing points, pass or fail, or the fit",
        ),
    }),
  ])
  .describe("what a match does: add points, disqualify or lower the lead's rank");
export type RuleEffect = z.infer<typeof RuleEffectSchema>;

const signalTests = {
  exists: {
    op: z.literal("exists").describe("matches when at least one signal passes the filter"),
  },
  missing: {
    op: z
      .literal("missing")
      .describe("matches when no signal passes the filter after the steps ran"),
    steps: z
      .array(EnrichStepSchema)
      .min(1)
      .describe("the enrichment steps that must have run before a missing signal counts"),
  },
  atLeast: {
    op: z.literal("atLeast").describe("matches when at least n signals pass the filter"),
    n: numberBetween(2, 50, { whole: true }).describe("how many signals must pass the filter"),
  },
};

export const SignalTestSchema = z.discriminatedUnion("op", [
  z.object(signalTests.exists),
  z.object(signalTests.missing),
  z.object(signalTests.atLeast),
]);
export type SignalTest = z.infer<typeof SignalTestSchema>;

const ruleBase = {
  id: z
    .string()
    .regex(/^[a-z0-9-]{1,40}$/)
    .describe("the rule's id: lowercase letters, digits and dashes, unique in the service"),
  label: z.string().min(1).max(120).describe("what the rule says, in words the user reads"),
  effect: RuleEffectSchema,
};

const signalRule = {
  ...ruleBase,
  kind: z.literal("signal").describe("signal: the rule tests the company's signals"),
  filter: z
    .string()
    .min(1)
    .max(2000)
    .describe(
      'a CEL expression over a signal that picks the signals the rule looks at; text.matches(regex) takes a regex with no inline flags such as (?i): lower-case first, as in s.value.title.lowerAscii().matches("devops|sre")',
    ),
};
const factRule = {
  ...ruleBase,
  kind: z.literal("fact").describe("fact: the rule tests the company's facts"),
  expr: z
    .string()
    .min(1)
    .max(2000)
    .describe(
      'a CEL expression over the company\'s facts that is true when the rule matches; text.matches(regex) takes a regex with no inline flags such as (?i): lower-case first, as in company.hqCountry.lowerAscii().matches("^(de|fr|nl)$")',
    ),
};

export const RuleSchema = z.discriminatedUnion("kind", [
  z.object({
    ...signalRule,
    test: SignalTestSchema.describe("how many of the filtered signals make the rule match"),
  }),
  z.object(factRule),
]);

/** A rule that refuses unknown keys at every level, for agent input. */
export const StrictRuleSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      ...signalRule,
      test: z
        .discriminatedUnion("op", [
          z.strictObject(signalTests.exists),
          z.strictObject(signalTests.missing),
          z.strictObject(signalTests.atLeast),
        ])
        .describe("how many of the filtered signals make the rule match"),
    }),
    z.strictObject(factRule),
  ])
  .meta({ id: "Rule" });
export type Rule = z.infer<typeof RuleSchema>;
export type SignalRule = Extract<Rule, { kind: "signal" }>;
export type FactRule = Extract<Rule, { kind: "fact" }>;

export const RuleMatchSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  points: z.number().nullable(),
  disqualify: z.boolean(),
  rank: z.number().nullable().optional(),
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
  z.object({ kind: z.literal("unresearched") }),
]);
export type RuleMissReason = z.infer<typeof RuleMissReasonSchema>;

export const RuleMissSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  points: z.number().nullable(),
  disqualify: z.boolean(),
  rank: z.number().nullable().optional(),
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
