import { z } from "zod";
import type { NodeTypeDefinition } from "../engine/pipeline";
import { ServiceSlugSchema } from "../services";

export const ReadinessConfigSchema = z.object({
  services: z.union([z.literal("all"), z.array(ServiceSlugSchema).min(1).max(50)]),
});
export type ReadinessConfig = z.infer<typeof ReadinessConfigSchema>;

export const readinessNode: NodeTypeDefinition<ReadinessConfig> = {
  type: "readiness",
  label: "Readiness",
  configSchema: ReadinessConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "inline",
};
