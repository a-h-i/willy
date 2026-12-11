import { renderTemplate } from "@willy/shared/cel";
import type { StepCall } from "@willy/shared/engine";
import { errorMessage } from "@willy/shared/log";
import { type LlmConfig, llmNode } from "@willy/shared/nodes";
import { celContext } from "../cel";
import { registerNodeType } from "../registry";
import type { NodeContext } from "../types";

/** The most characters a rendered system and prompt may hold together. */
export const MAX_RENDERED_CHARS = 400_000;

function render(
  field: "system" | "prompt",
  text: string,
  vars: Parameters<typeof renderTemplate>[1],
) {
  try {
    return renderTemplate(text, vars);
  } catch (err) {
    throw new Error(`${field}: ${errorMessage(err)}`);
  }
}

/** Builds the model call with `system` and `prompt` rendered over the node's expression variables. */
async function buildCall(ctx: NodeContext<LlmConfig>): Promise<StepCall> {
  const { connectors, system, prompt, outputSchema, findingMap } = ctx.node.config;
  const vars = await celContext(ctx);
  const renderedSystem = render("system", system, vars);
  const renderedPrompt = render("prompt", prompt, vars);
  const size = renderedSystem.length + renderedPrompt.length;
  if (size > MAX_RENDERED_CHARS) {
    throw new Error(
      `the rendered system and prompt are ${size} characters, over the ${MAX_RENDERED_CHARS} limit`,
    );
  }
  return {
    kind: "llm",
    connectors,
    system: renderedSystem,
    prompt: renderedPrompt,
    outputSchema,
    findingMap,
  };
}

registerNodeType(llmNode, buildCall);
