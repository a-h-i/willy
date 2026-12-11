import { evaluateCondition } from "@willy/shared/cel";
import { branchNode } from "@willy/shared/nodes";
import { celContext } from "../cel";
import { registerNodeType } from "../registry";

registerNodeType(branchNode, async (ctx) => {
  const taken = evaluateCondition(ctx.node.config.condition, await celContext(ctx));
  return { ports: [taken ? "true" : "false"] };
});
