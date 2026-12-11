import { z } from "zod";
import { checkExpression } from "../cel";
import type { NodeTypeDefinition } from "../engine/pipeline";

export const BroadcastConfigSchema = z
  .object({
    subject: z
      .string()
      .regex(
        /^[a-z0-9_-]+(\.[a-z0-9_-]+){0,7}$/,
        "use up to 8 dot-separated parts of a-z, 0-9, _ and -",
      ),
    payload: z.string().min(1).max(2000).meta({ editor: "cel" }).optional(),
  })
  .superRefine(({ payload }, ctx) => {
    if (payload === undefined) return;
    const checked = checkExpression(payload);
    if (!checked.ok) ctx.addIssue({ code: "custom", path: ["payload"], message: checked.message });
  });
export type BroadcastConfig = z.infer<typeof BroadcastConfigSchema>;

export const broadcastNode: NodeTypeDefinition<BroadcastConfig> = {
  type: "broadcast",
  label: "Broadcast",
  configSchema: BroadcastConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "inline",
};
