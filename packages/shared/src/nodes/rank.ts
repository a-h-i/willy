import { z } from "zod";
import type { NodeTypeDefinition } from "../engine/pipeline";

export const RankConfigSchema = z
  .object({
    weights: z
      .object({
        fit: z.number().min(0).max(1).default(0.8),
        rules: z.number().min(0).max(1).default(0.2),
      })
      .default({ fit: 0.8, rules: 0.2 }),
  })
  .superRefine(({ weights }, ctx) => {
    if (weights.fit === 0 && weights.rules === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["weights"],
        message: "fit and rules may not both be 0",
      });
    }
  });
export type RankConfig = z.infer<typeof RankConfigSchema>;

export const rankNode: NodeTypeDefinition<RankConfig> = {
  type: "rank",
  label: "Rank",
  configSchema: RankConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "inline",
};
