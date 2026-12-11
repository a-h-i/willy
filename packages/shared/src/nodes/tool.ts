import { z } from "zod";
import { checkExpression } from "../cel";
import type { NodeTypeDefinition } from "../engine/pipeline";
import { ToolNameSchema } from "../engine/steps";

const MAX_FIELDS = 50;

const InputSchema = z
  .record(z.string().min(1).max(64), z.string().min(1).max(2000).meta({ editor: "cel" }))
  .refine((input) => Object.keys(input).length <= MAX_FIELDS, {
    message: `at most ${MAX_FIELDS} input fields`,
  })
  .superRefine((input, ctx) => {
    for (const [field, expr] of Object.entries(input)) {
      const checked = checkExpression(expr);
      if (!checked.ok) ctx.addIssue({ code: "custom", path: [field], message: checked.message });
    }
  })
  .meta({ editor: "toolInput" });

export const ToolConfigSchema = z.object({
  tool: ToolNameSchema.meta({ editor: "tool" }),
  input: InputSchema,
});
export type ToolConfig = z.infer<typeof ToolConfigSchema>;

export const SourceConfigSchema = ToolConfigSchema.extend({
  maxNew: z.number().int().min(1).max(1000).default(200),
});
export type SourceConfig = z.infer<typeof SourceConfigSchema>;

export const toolNode: NodeTypeDefinition<ToolConfig> = {
  type: "tool",
  label: "Tool",
  configSchema: ToolConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "step",
};

export const sourceNode: NodeTypeDefinition<SourceConfig> = {
  type: "source",
  label: "Source",
  configSchema: SourceConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "step",
};
