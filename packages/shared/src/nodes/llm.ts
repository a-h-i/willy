import { z } from "zod";
import { checkTemplate } from "../cel";
import type { NodeTypeDefinition } from "../engine/pipeline";
import {
  ConnectorCapabilitySchema,
  compileJsonSchema,
  FindingMapSchema,
  JsonSchemaSchema,
} from "../engine/steps";

/** The models an `llm` or `fit` node may run on, 1 to 10. */
export const ConnectorListSchema = z
  .array(ConnectorCapabilitySchema)
  .min(1)
  .max(10)
  .meta({ editor: "connectors" });

export const LlmConfigSchema = z
  .object({
    connectors: ConnectorListSchema,
    system: z.string().max(20000).meta({ editor: "template" }),
    prompt: z.string().min(1).max(50000).meta({ editor: "template" }),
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
export type LlmConfig = z.infer<typeof LlmConfigSchema>;

export const llmNode: NodeTypeDefinition<LlmConfig> = {
  type: "llm",
  label: "LLM",
  configSchema: LlmConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "step",
};
