import { leads } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { assessCompany } from "./assess";

/** Stores the company's current rank on its lead; the caller holds the company row lock. */
export async function refreshLead(tx: Tx, companyId: string, now: Date): Promise<void> {
  const a = await assessCompany(tx, companyId, now);
  if (!a) return;
  const rank = {
    score: a.score,
    topServiceId: a.topServiceId,
    breakdown: a.breakdown,
    why: a.why,
    rankedAt: now,
  };
  await tx
    .insert(leads)
    .values({ companyId, ...rank })
    .onConflictDoUpdate({ target: leads.companyId, set: rank });
}
