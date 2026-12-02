import { and, eq, isNull, sql } from "drizzle-orm";
import { companies, fits, leads } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";

/** Counts a changed merge on the company and marks a prospect's current fits stale; the caller holds the company row lock. */
export async function markFitsStale(tx: Tx, companyId: string, now: Date): Promise<void> {
  await tx
    .update(companies)
    .set({ mergeSeq: sql`${companies.mergeSeq} + 1` })
    .where(eq(companies.id, companyId));
  await tx
    .update(fits)
    .set({ staleAt: now })
    .where(
      and(
        eq(fits.companyId, companyId),
        isNull(fits.supersededAt),
        sql`EXISTS (SELECT 1 FROM ${leads} WHERE ${leads.companyId} = ${companyId} AND ${isProspect})`,
      ),
    );
}
