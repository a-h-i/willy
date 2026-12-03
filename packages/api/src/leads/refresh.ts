import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";
import { leads } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { assessCompany } from "./assess";
import { applyWillyStatus, ensureLead } from "./lifecycle";

/** `value` as the database returns it: JSON without undefined keys. */
const stored = (value: unknown) => JSON.parse(JSON.stringify(value));

/** Stores the company's current rank on its lead and applies willy's verdict to its status; the caller holds the company row lock. */
export async function refreshLead(tx: Tx, companyId: string, now: Date): Promise<void> {
  const a = await assessCompany(tx, companyId, now);
  if (!a) return;
  await ensureLead(tx, companyId, now);
  const [before] = await tx.select().from(leads).where(eq(leads.companyId, companyId));
  const changed =
    !before ||
    before.score !== a.score ||
    before.topServiceId !== a.topServiceId ||
    !isDeepStrictEqual(before.breakdown, stored(a.breakdown)) ||
    !isDeepStrictEqual(before.why, stored(a.why ?? null));
  await tx
    .update(leads)
    .set({
      score: a.score,
      topServiceId: a.topServiceId,
      breakdown: a.breakdown,
      why: a.why,
      rankedAt: now,
    })
    .where(eq(leads.companyId, companyId));
  if (changed) {
    touch(tx, { kind: "lead", companyId });
    touch(tx, { kind: "card", companyId });
  }
  await applyWillyStatus(tx, companyId, { ...a.verdict, topServiceId: a.topServiceId }, now);
}
