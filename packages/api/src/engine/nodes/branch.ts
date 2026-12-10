import { z } from "zod";
import { checkCondition, evaluateCondition } from "../cel";
import { registerNodeType } from "../registry";

const ConfigSchema = z.object({
  condition: z.string().min(1).max(2000),
});

const typedCondition = ConfigSchema.superRefine(({ condition }, ctx) => {
  const checked = checkCondition(condition);
  if (!checked.ok) ctx.addIssue({ code: "custom", path: ["condition"], message: checked.message });
});

registerNodeType(
  {
    type: "branch",
    label: "Branch",
    configSchema: typedCondition,
    inPorts: ["in"],
    outPorts: () => ["true", "false"],
    execution: "inline",
  },
  async (ctx) => {
    const [{ findings }, results] = await Promise.all([ctx.view(), ctx.results()]);
    const view = Object.fromEntries(Object.entries(findings).map(([kind, f]) => [kind, f.value]));
    const taken = evaluateCondition(ctx.node.config.condition, { view, results });
    return { ports: [taken ? "true" : "false"] };
  },
);
