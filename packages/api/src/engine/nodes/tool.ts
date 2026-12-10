import { type JsonValue, type StepCall, ToolNameSchema } from "@willy/shared/engine";
import { errorMessage } from "@willy/shared/log";
import { z } from "zod";
import { celContext, checkExpression, evaluate } from "../cel";
import { registerNodeType } from "../registry";
import type { NodeContext } from "../types";

const MAX_FIELDS = 50;

const InputSchema = z
  .record(z.string().min(1).max(64), z.string().min(1).max(2000))
  .refine((input) => Object.keys(input).length <= MAX_FIELDS, {
    message: `at most ${MAX_FIELDS} input fields`,
  })
  .superRefine((input, ctx) => {
    for (const [field, expr] of Object.entries(input)) {
      const checked = checkExpression(expr);
      if (!checked.ok) ctx.addIssue({ code: "custom", path: [field], message: checked.message });
    }
  });

const ToolConfigSchema = z.object({ tool: ToolNameSchema, input: InputSchema });

const SourceConfigSchema = ToolConfigSchema.extend({
  maxNew: z.number().int().min(1).max(1000).default(200),
});

/** Builds the tool call, each input field the value of its expression; a failing field throws a one-line error naming it. */
async function buildCall(ctx: NodeContext<z.infer<typeof ToolConfigSchema>>): Promise<StepCall> {
  const vars = await celContext(ctx);
  const input: Record<string, JsonValue> = {};
  for (const [field, expr] of Object.entries(ctx.node.config.input)) {
    try {
      input[field] = evaluate(expr, vars);
    } catch (err) {
      throw new Error(`input.${field}: ${errorMessage(err).split("\n")[0]}`);
    }
  }
  return { kind: "tool", tool: ctx.node.config.tool, input };
}

registerNodeType(
  {
    type: "tool",
    label: "Tool",
    configSchema: ToolConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "step",
  },
  buildCall,
);

registerNodeType(
  {
    type: "source",
    label: "Source",
    configSchema: SourceConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "step",
  },
  buildCall,
  { emits: true, source: { maxNew: (config) => config.maxNew } },
);
