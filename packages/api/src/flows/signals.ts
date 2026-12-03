import { type EnrichStep, type Signal, signalKey } from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import { enrichSteps, signals } from "../db/schema";
import type { Tx } from "../jobs/queue";

/** Stamps a step as completed for the company; true when it had no stamp before. */
export async function stampStep(
  tx: Tx,
  companyId: string,
  step: EnrichStep,
  now: Date,
): Promise<boolean> {
  const [row] = await tx
    .insert(enrichSteps)
    .values({ companyId, step, completedAt: now })
    .onConflictDoUpdate({
      target: [enrichSteps.companyId, enrichSteps.step],
      set: { completedAt: now },
    })
    .returning({ created: sql<boolean>`xmax = 0` });
  return row?.created === true;
}

/** Replaces the company's signals of one step with the result's signals of that step, one per key, inserted in key order, each with its job id from `jobIds` (else `jobId`). */
export async function writeSignals(
  tx: Tx,
  companyId: string,
  step: EnrichStep,
  results: Signal[],
  jobId: string | null,
  jobIds?: Map<string, string | null>,
): Promise<void> {
  await tx.delete(signals).where(and(eq(signals.companyId, companyId), eq(signals.step, step)));
  const byKey = new Map<string, Signal>();
  for (const s of results) {
    const key = signalKey(s);
    if (s.step === step && !byKey.has(key)) byKey.set(key, s);
  }
  const rows = [...byKey]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, s]) => ({
      companyId,
      step: s.step,
      type: s.type,
      value: s.value,
      url: s.url,
      strength: s.strength,
      observedAt: new Date(s.observedAt),
      key,
      evidence: s.evidence ?? null,
      jobId: jobIds?.has(key) ? (jobIds.get(key) ?? null) : jobId,
    }));
  if (rows.length > 0) await tx.insert(signals).values(rows);
}
