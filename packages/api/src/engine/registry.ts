import type { NodeTypeDefinition } from "@willy/shared/engine";
import type { InlineExecutor, StepBuilder } from "./types";

/** A registered node type: its definition and how it executes. */
export type RegisteredNode =
  | { def: NodeTypeDefinition; execution: "inline"; run: InlineExecutor }
  | { def: NodeTypeDefinition; execution: "step"; build: StepBuilder };

const registered = new Map<string, RegisteredNode>();
const definitions = new Map<string, NodeTypeDefinition>();

/** Registers a node type with its executor; throws when the type is already registered. */
export function registerNodeType<C>(
  def: NodeTypeDefinition<C>,
  executor: InlineExecutor<C> | StepBuilder<C>,
): void {
  if (registered.has(def.type)) throw new Error(`node type ${def.type} already registered`);
  const erased = def as NodeTypeDefinition;
  if (def.execution === "inline") {
    registered.set(def.type, { def: erased, execution: "inline", run: executor as InlineExecutor });
  } else if (def.execution === "step") {
    registered.set(def.type, { def: erased, execution: "step", build: executor as StepBuilder });
  } else {
    throw new Error(`node type ${def.type}: ${def.execution} nodes are not supported`);
  }
  definitions.set(def.type, erased);
}

/** The registered node type of this name. */
export const registeredNode = (type: string): RegisteredNode | undefined => registered.get(type);

/** Every registered node type definition, by type. */
export const nodeTypes = (): ReadonlyMap<string, NodeTypeDefinition> => definitions;
