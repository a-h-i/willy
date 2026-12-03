import type { Capability, FlowNode, JobType } from "@willy/shared";
import { enqueueOnce, type Tx } from "../jobs/queue";

/** Queues a flow node's step for the company unless one is active, at `priority` (0 by default), without waiting on an active one. */
export function enqueueStep(
  tx: Tx,
  company: { id: string; domain: string },
  node: FlowNode,
  type: JobType,
  payload: unknown,
  now: Date,
  { requires, priority = 0 }: { requires?: Capability[]; priority?: number } = {},
): Promise<boolean> {
  return enqueueOnce(tx, type, payload, {
    now,
    idempotencyKey: `flow:${node}:${company.domain}`,
    priority,
    requires,
    flow: { node, companyId: company.id },
  });
}
