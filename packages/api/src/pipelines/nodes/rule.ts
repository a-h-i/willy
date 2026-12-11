import { ServiceSlugSchema } from "@willy/shared";
import { z } from "zod";
import { type NodeResult, registerNodeType } from "../../engine";
import { celContext, checkCondition, evaluateCondition } from "../../engine/cel";

export const RuleEffectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("points"), points: z.number().int().min(1).max(100) }),
  z.object({ kind: z.literal("disqualify") }),
]);
export type RuleEffect = z.infer<typeof RuleEffectSchema>;

/** A rule's outcome: whether its condition held, its effect and the service it is bound to (null for every service). */
export const RuleOutcomeSchema = z.object({
  label: z.string(),
  matched: z.boolean(),
  effect: RuleEffectSchema,
  service: ServiceSlugSchema.nullable(),
});
export type RuleOutcome = z.infer<typeof RuleOutcomeSchema>;

/** A matched rule as a fit and a rank see it. */
export interface RuleHit {
  nodeId: string;
  label: string;
  effect: RuleEffect;
}

/** The matched upstream rules that hold for this service: unbound ones and ones bound to it, in node id order. */
export function ruleHitsFor(results: Record<string, NodeResult>, service: string): RuleHit[] {
  return Object.entries(results)
    .filter(([, result]) => result.type === "rule")
    .flatMap(([nodeId, result]) => {
      const parsed = RuleOutcomeSchema.safeParse(result.outcome);
      if (!parsed.success) return [];
      const { label, matched, effect, service: bound } = parsed.data;
      return matched && (bound === null || bound === service) ? [{ nodeId, label, effect }] : [];
    })
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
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
