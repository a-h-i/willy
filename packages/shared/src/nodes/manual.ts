import { z } from "zod";
import type { NodeTypeDefinition } from "../engine/pipeline";

export const manualNode: NodeTypeDefinition<Record<string, never>> = {
  type: "manual",
  label: "Manual",
  configSchema: z.object({}),
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "inline",
};
