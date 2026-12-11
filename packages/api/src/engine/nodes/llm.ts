import {
  ConnectorCapabilitySchema,
  compileJsonSchema,
  FindingMapSchema,
  JsonSchemaSchema,
  type StepCall,
} from "@willy/shared/engine";
import { errorMessage } from "@willy/shared/log";
import { z } from "zod";
import { celContext } from "../cel";
import { registerNodeType } from "../registry";
import { checkTemplate, renderTemplate } from "../template";
import type { NodeContext } from "../types";

/** The most characters a rendered system and prompt may hold together. */
export const MAX_RENDERED_CHARS = 400_000;

/** The models an `llm` node may run on, 1 to 10. */
export const ConnectorListSchema = z.array(ConnectorCapabilitySchema).min(1).max(10);

const LlmConfigSchema = z
  .object({
    connectors: ConnectorListSchema,
    system: z.string().max(20000),
    prompt: z.string().min(1).max(50000),
    outputSchema: JsonSchemaSchema,
    findingMap: FindingMapSchema,
  })
  .superRefine((config, ctx) => {
    for (const field of ["system", "prompt"] as const) {
      const checked = checkTemplate(config[field]);
      if (!checked.ok) ctx.addIssue({ code: "custom", path: [field], message: checked.message });
    }
    const compiled = compileJsonSchema(config.outputSchema);
    if (!compiled.ok) {
      ctx.addIssue({ code: "custom", path: ["outputSchema"], message: compiled.error });
    }
  });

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
async function buildCall(ctx: NodeContext<z.infer<typeof LlmConfigSchema>>): Promise<StepCall> {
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

registerNodeType(
  {
    type: "llm",
    label: "LLM",
    configSchema: LlmConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "step",
  },
  buildCall,
);
