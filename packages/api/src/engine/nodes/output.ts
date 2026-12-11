import { outputNode } from "@willy/shared/nodes";
import { registerNodeType } from "../registry";

registerNodeType(
  outputNode,
  async (ctx) => {
    if (!ctx.entity) throw new Error("a run without an entity has nothing to output");
    return { ports: [], emit: [ctx.entity] };
  },
  { emits: true },
);
