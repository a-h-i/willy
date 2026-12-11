import { z } from "zod";
import { checkCondition } from "../cel";
import type { NodeTypeDefinition } from "../engine/pipeline";
import { RuleEffectSchema } from "../fits";
import { ServiceSlugSchema } from "../services";

export const RuleConfigSchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    condition: z.string().min(1).max(2000).meta({ editor: "condition" }),
    effect: RuleEffectSchema,
    service: ServiceSlugSchema.meta({ editor: "service" }).optional(),
  })
  .superRefine(({ condition }, ctx) => {
    const checked = checkCondition(condition);
    if (!checked.ok)
      ctx.addIssue({ code: "custom", path: ["condition"], message: checked.message });
  });
export type RuleConfig = z.infer<typeof RuleConfigSchema>;

export const ruleNode: NodeTypeDefinition<RuleConfig> = {
  type: "rule",
  label: "Rule",
  configSchema: RuleConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "inline",
};
