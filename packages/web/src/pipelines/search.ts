import { NodeIdSchema, type NodeStateFilter, NodeStateFilterSchema } from "@willy/shared/engine";
import type { RunFilters } from "./use-runs";

/** The pipeline page's URL search: a version, and a node in a state; anything invalid is dropped, and a node or a state alone too. */
export function parsePipelineSearch(search: Record<string, unknown>): RunFilters {
  const version = Number(search.version);
  const node = NodeIdSchema.safeParse(
    typeof search.node === "number" ? String(search.node) : search.node,
  );
  const state = NodeStateFilterSchema.safeParse(search.nodeState);
  const filtered = node.success && state.success;
  return {
    version: Number.isInteger(version) && version >= 1 ? version : undefined,
    node: filtered ? node.data : undefined,
    nodeState: filtered ? (state.data as NodeStateFilter) : undefined,
  };
}
