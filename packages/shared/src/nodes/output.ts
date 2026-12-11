import { z } from "zod";
import type { NodeTypeDefinition } from "../engine/pipeline";

export const outputNode: NodeTypeDefinition<Record<string, never>> = {
  type: "output",
  label: "Output",
  configSchema: z.object({}),
  inPorts: ["in"],
  outPorts: () => [],
  execution: "inline",
};
