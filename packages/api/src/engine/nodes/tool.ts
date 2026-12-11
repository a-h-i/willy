import { evaluate } from "@willy/shared/cel";
import type { JsonValue, StepCall } from "@willy/shared/engine";
import { errorMessage } from "@willy/shared/log";
import { type SourceConfig, sourceNode, type ToolConfig, toolNode } from "@willy/shared/nodes";
import { celContext } from "../cel";
import { registerNodeType } from "../registry";
import type { NodeContext } from "../types";

/** Builds the tool call, each input field the value of its expression; a failing field throws a one-line error naming it. */
async function buildCall(ctx: NodeContext<ToolConfig>): Promise<StepCall> {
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

registerNodeType(toolNode, buildCall);

registerNodeType(sourceNode, buildCall, {
  emits: true,
  source: { maxNew: (config: SourceConfig) => config.maxNew },
});
