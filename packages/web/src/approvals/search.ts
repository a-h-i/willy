import { ApprovalsQuerySchema } from "@willy/shared/engine";

/** The Approvals page's URL search: a run, and a node of it. */
export interface ApprovalsSearch {
  run?: string;
  node?: string;
}

/** Reads the Approvals page's search; an invalid run is dropped, and a node without a valid run, or invalid, too. */
export function parseApprovalsSearch(search: Record<string, unknown>): ApprovalsSearch {
  const node = typeof search.node === "number" ? String(search.node) : search.node;
  const both = ApprovalsQuerySchema.safeParse({ runId: search.run, nodeId: node });
  if (both.success && both.data.runId) return { run: both.data.runId, node: both.data.nodeId };
  const run = ApprovalsQuerySchema.safeParse({ runId: search.run });
  return run.success && run.data.runId ? { run: run.data.runId } : {};
}
