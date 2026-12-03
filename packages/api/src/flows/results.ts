import type { FlowNode } from "@willy/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { flowResults, flowRuns } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";

export interface FlowResult {
  node: FlowNode;
  data: unknown;
  jobId: string | null;
  landedAt: Date;
  /** Landed in the company's current run. */
  current: boolean;
}

/** Stores a node's accepted output for the company, replacing its previous row. */
export async function putResult(
  tx: Tx,
  companyId: string,
  node: FlowNode,
  data: unknown,
  jobId: string | null,
  now: Date,
): Promise<void> {
  await tx
    .insert(flowResults)
    .values({ companyId, node, data, jobId, landedAt: now })
    .onConflictDoUpdate({
      target: [flowResults.companyId, flowResults.node],
      set: { data, jobId, landedAt: now },
    });
}

/** The company's stored results of these nodes, in the order of `nodes`. */
export async function loadResults(
  db: DbOrTx,
  companyId: string,
  nodes: readonly FlowNode[],
): Promise<FlowResult[]> {
  if (nodes.length === 0) return [];
  const order = sql`array_position(ARRAY[${sql.join(
    nodes.map((n) => sql`${n}`),
    sql`, `,
  )}]::text[], ${flowResults.node})`;
  return db
    .select({
      node: flowResults.node,
      data: flowResults.data,
      jobId: flowResults.jobId,
      landedAt: flowResults.landedAt,
      current: sql<boolean>`coalesce(${flowResults.landedAt} >= ${flowRuns.startedAt}, false)`,
    })
    .from(flowResults)
    .leftJoin(flowRuns, eq(flowRuns.companyId, flowResults.companyId))
    .where(and(eq(flowResults.companyId, companyId), inArray(flowResults.node, [...nodes])))
    .orderBy(order);
}
