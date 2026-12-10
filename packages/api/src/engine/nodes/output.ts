import { z } from "zod";
import { registerNodeType } from "../registry";

registerNodeType(
  {
    type: "output",
    label: "Output",
    configSchema: z.object({}),
    inPorts: ["in"],
    outPorts: () => [],
    execution: "inline",
  },
  async (ctx) => {
    if (!ctx.entity) throw new Error("a run without an entity has nothing to output");
    return { ports: [], emit: [ctx.entity] };
  },
  { emits: true },
);
