import { z } from "zod";
import type { NodeTypeDefinition } from "../engine/pipeline";
import { ServiceSlugSchema } from "../services";
import { ConnectorListSchema } from "./llm";

export const FitConfigSchema = z.object({
  service: ServiceSlugSchema.meta({ editor: "service" }),
  connectors: ConnectorListSchema,
  guidance: z.string().max(2000).optional(),
});
export type FitConfig = z.infer<typeof FitConfigSchema>;

export const fitNode: NodeTypeDefinition<FitConfig> = {
  type: "fit",
  label: "Fit",
  configSchema: FitConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "step",
};
