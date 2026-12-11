import type { NodeTypeDefinition } from "@willy/shared/engine";
import type { InlineExecutor, StepBuilder } from "./types";

/** How a node type takes part in delivery: an emitting node's entities start its subscribers' runs; a source's entities are admitted as companies, at most `maxNew` new ones per result, with the findings of known companies stored unless `skipKnownFindings`. */
export interface NodeTypeOptions<C = unknown> {
  emits?: boolean;
  source?: { maxNew(config: C): number; skipKnownFindings?: boolean };
}

/** A registered node type: its definition, how it executes, whether it emits and whether it is a source. */
export type RegisteredNode = {
  def: NodeTypeDefinition;
  emits: boolean;
  source?: NodeTypeOptions["source"];
} & (
  | { execution: "inline"; run: InlineExecutor }
  | { execution: "step"; build: StepBuilder }
  | { execution: "trigger" }
  | { execution: "wait" }
);

const registered = new Map<string, RegisteredNode>();
const definitions = new Map<string, NodeTypeDefinition>();

/** Registers a node type with its executor (none for a trigger or a wait); throws when the type is already registered. */
export function registerNodeType<C>(
  def: NodeTypeDefinition<C>,
  executor?: InlineExecutor<C> | StepBuilder<C>,
  opts: NodeTypeOptions<C> = {},
): void {
  if (registered.has(def.type)) throw new Error(`node type ${def.type} already registered`);
  const erased = def as NodeTypeDefinition;
  const base = {
    def: erased,
    emits: opts.emits ?? false,
    source: opts.source as NodeTypeOptions["source"],
  };
  if (def.execution === "trigger" || def.execution === "wait") {
    if (executor) throw new Error(`node type ${def.type}: a ${def.execution} node has no executor`);
    registered.set(
      def.type,
      def.execution === "trigger"
        ? { ...base, execution: "trigger" }
        : { ...base, execution: "wait" },
    );
  } else if (!executor) {
    throw new Error(`node type ${def.type}: ${def.execution} nodes need an executor`);
  } else if (def.execution === "inline") {
    registered.set(def.type, { ...base, execution: "inline", run: executor as InlineExecutor });
  } else {
    registered.set(def.type, { ...base, execution: "step", build: executor as StepBuilder });
  }
  definitions.set(def.type, erased);
}

/** The registered node type of this name. */
export const registeredNode = (type: string): RegisteredNode | undefined => registered.get(type);

/** Every registered node type definition, by type. */
export const nodeTypes = (): ReadonlyMap<string, NodeTypeDefinition> => definitions;
