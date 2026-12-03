import type { Logger } from "@willy/shared/log";
import { sql } from "drizzle-orm";
import { reevaluations } from "../db/schema";
import type { Tx } from "../jobs/queue";

/** Asks for one more re-evaluation pass of the company; `evidence` raises its evidence time to `now`, `merge` asks the pass to merge facts, posts and contacts; logged at debug to `logger`. */
export async function requestReevaluation(
  tx: Tx,
  companyId: string,
  now: Date,
  opts: { evidence?: boolean; merge?: boolean; logger?: Logger } = {},
): Promise<void> {
  const r = reevaluations;
  await tx
    .insert(r)
    .values({
      companyId,
      requested: 1,
      done: 0,
      requestedAt: now,
      evidenceAt: opts.evidence ? now : null,
      mergeAt: opts.merge ? 1 : null,
    })
    .onConflictDoUpdate({
      target: r.companyId,
      set: {
        requested: sql`${r.requested} + 1`,
        requestedAt: sql`CASE WHEN ${r.done} = ${r.requested} THEN excluded.requested_at ELSE ${r.requestedAt} END`,
        evidenceAt: sql`greatest(${r.evidenceAt}, excluded.evidence_at)`,
        mergeAt: opts.merge ? sql`${r.requested} + 1` : sql`${r.mergeAt}`,
      },
    });
  opts.logger?.debug(
    { companyId, evidence: opts.evidence ?? false, merge: opts.merge ?? false },
    "re-evaluation requested",
  );
}
