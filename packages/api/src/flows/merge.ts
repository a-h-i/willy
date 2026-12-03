import type { EnrichStep, FlowNode } from "@willy/shared";
import { type Signal, signalKey } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import { companies, enrichSteps, flowResults, signals } from "../db/schema";
import type { Tx } from "../jobs/queue";

export type StoredSignal = typeof signals.$inferSelect;

/** JSON with object keys sorted, so a value read back from jsonb compares equal to the one written. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/** Updates in place the stored signals whose merged twin differs in value, url, strength, evidence, observation or job; true when any row changed. */
export async function updateProvenance(
  tx: Tx,
  merged: Signal[],
  stored: StoredSignal[],
  jobIds: Map<string, string | null>,
): Promise<boolean> {
  const storedByKey = new Map(stored.map((s) => [s.key, s]));
  let updated = false;
  for (const m of merged) {
    const key = signalKey(m);
    const s = storedByKey.get(key);
    if (!s) continue;
    const next = {
      value: m.value,
      url: m.url,
      strength: m.strength,
      evidence: m.evidence ?? null,
      observedAt: new Date(m.observedAt),
      jobId: jobIds.get(key) ?? null,
    };
    const same =
      canonical(s.value) === canonical(next.value) &&
      s.url === next.url &&
      s.strength === next.strength &&
      s.evidence === next.evidence &&
      s.observedAt.getTime() === next.observedAt.getTime() &&
      s.jobId === next.jobId;
    if (same) continue;
    await tx.update(signals).set(next).where(eq(signals.id, s.id));
    updated = true;
  }
  return updated;
}

/** Counts a changed merge on the company, which marks fits judged on an earlier one stale at the pass. */
export async function countMerge(tx: Tx, companyId: string): Promise<void> {
  await tx
    .update(companies)
    .set({ mergeSeq: sql`${companies.mergeSeq} + 1` })
    .where(eq(companies.id, companyId));
}

/** Stamps the step at the newest landing of these nodes, never moving its stamp back; no stamp without a landing. */
export async function stampLanded(
  tx: Tx,
  companyId: string,
  step: EnrichStep,
  nodes: readonly FlowNode[],
): Promise<void> {
  const list = sql.join(
    nodes.map((n) => sql`${n}`),
    sql`, `,
  );
  await tx.execute(sql`
    INSERT INTO ${enrichSteps} (company_id, step, completed_at)
    SELECT ${companyId}, ${step}, max(${flowResults.landedAt})
    FROM ${flowResults}
    WHERE ${flowResults.companyId} = ${companyId} AND ${flowResults.node} IN (${list})
    HAVING max(${flowResults.landedAt}) IS NOT NULL
    ON CONFLICT (company_id, step) DO UPDATE
    SET completed_at = greatest(${enrichSteps.completedAt}, excluded.completed_at)`);
}
