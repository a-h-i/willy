import type { NodeTypeDefinition } from "../engine/pipeline";
import { approvalNode } from "./approval";
import { branchNode } from "./branch";
import { broadcastNode } from "./broadcast";
import { fitNode } from "./fit";
import { intakeNode } from "./intake";
import { leaderContactsNode } from "./leader-contacts";
import { llmNode } from "./llm";
import { manualNode } from "./manual";
import { outputNode } from "./output";
import { rankNode } from "./rank";
import { readinessNode } from "./readiness";
import { ruleNode } from "./rule";
import { sourceNode, toolNode } from "./tool";
import { clickNode, cronNode, subscribeNode } from "./triggers";

const DEFINITIONS = [
  clickNode,
  cronNode,
  subscribeNode,
  manualNode,
  branchNode,
  toolNode,
  sourceNode,
  llmNode,
  outputNode,
  broadcastNode,
  approvalNode,
  intakeNode,
  ruleNode,
  fitNode,
  rankNode,
  readinessNode,
  leaderContactsNode,
] as NodeTypeDefinition[];

/** Every node type willy knows, by type. */
export const NODE_TYPES: ReadonlyMap<string, NodeTypeDefinition> = new Map(
  DEFINITIONS.map((def) => [def.type, def]),
);
