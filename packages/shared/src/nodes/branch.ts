import { z } from "zod";
import { checkCondition } from "../cel";
import type { NodeTypeDefinition } from "../engine/pipeline";

export const BranchConfigSchema = z
  .object({
    condition: z.string().min(1).max(2000).meta({ editor: "condition" }),
  })
  .superRefine(({ condition }, ctx) => {
    const checked = checkCondition(condition);
    if (!checked.ok)
      ctx.addIssue({ code: "custom", path: ["condition"], message: checked.message });
  });
export type BranchConfig = z.infer<typeof BranchConfigSchema>;

export const branchNode: NodeTypeDefinition<BranchConfig> = {
  type: "branch",
  label: "Branch",
  configSchema: BranchConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["true", "false"],
  execution: "inline",
};
