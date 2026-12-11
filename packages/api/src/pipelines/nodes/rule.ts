import { RuleEffectSchema, type RuleHit, ServiceSlugSchema } from "@willy/shared";
import { z } from "zod";
import { type NodeResult, registerNodeType } from "../../engine";
import { celContext, checkCondition, evaluateCondition } from "../../engine/cel";

/** A rule's outcome: whether its condition held, its effect and the service it is bound to (null for every service). */
export const RuleOutcomeSchema = z.object({
  label: z.string(),
  matched: z.boolean(),
  effect: RuleEffectSchema,
  service: ServiceSlugSchema.nullable(),
});
export type RuleOutcome = z.infer<typeof RuleOutcomeSchema>;

/** The upstream rules that ran and hold for this service, unbound ones and ones bound to it, in node id order. */
function rulesFor(results: Record<string, NodeResult>, service: string) {
  return Object.entries(results)
    .filter(([, result]) => result.type === "rule")
    .flatMap(([nodeId, result]) => {
      const parsed = RuleOutcomeSchema.safeParse(result.outcome);
      if (!parsed.success) return [];
      const bound = parsed.data.service;
      return bound === null || bound === service ? [{ nodeId, ...parsed.data }] : [];
    })
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
}

/** The matched upstream rules that hold for this service: unbound ones and ones bound to it, in node id order. */
export function ruleHitsFor(results: Record<string, NodeResult>, service: string): RuleHit[] {
  return rulesFor(results, service)
    .filter((rule) => rule.matched)
    .map(({ nodeId, label, effect }) => ({ nodeId, label, effect }));
}

/** Whether an upstream points rule that ran holds for this service, matched or not. */
export function pointsRuleFor(results: Record<string, NodeResult>, service: string): boolean {
  return rulesFor(results, service).some((rule) => rule.effect.kind === "points");
}

const ConfigSchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    condition: z.string().min(1).max(2000),
    effect: RuleEffectSchema,
    service: ServiceSlugSchema.optional(),
  })
  .superRefine(({ condition }, ctx) => {
    const checked = checkCondition(condition);
    if (!checked.ok)
      ctx.addIssue({ code: "custom", path: ["condition"], message: checked.message });
  });

registerNodeType(
  {
    type: "rule",
    label: "Rule",
    configSchema: ConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async (ctx) => {
    const { label, condition, effect, service } = ctx.node.config;
    const matched = evaluateCondition(condition, await celContext(ctx));
    const outcome: RuleOutcome = { label, matched, effect, service: service ?? null };
    return { ports: ["out"], outcome };
  },
);
