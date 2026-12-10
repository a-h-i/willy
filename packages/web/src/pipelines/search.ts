import { NodeIdSchema, type NodeStateFilter, NodeStateFilterSchema } from "@willy/shared/engine";
import type { RunFilters } from "./use-runs";

/** The pipeline page's URL search: a version, and a node in a state; anything invalid is dropped, and a state without a node too. */
export function parsePipelineSearch(search: Record<string, unknown>): RunFilters {
  const version = Number(search.version);
  const node = NodeIdSchema.safeParse(search.node);
  const state = NodeStateFilterSchema.safeParse(search.nodeState);
  const withNode = node.success;
  return {
    version: Number.isInteger(version) && version >= 1 ? version : undefined,
    node: withNode ? node.data : undefined,
    nodeState: withNode && state.success ? (state.data as NodeStateFilter) : undefined,
  };
}
