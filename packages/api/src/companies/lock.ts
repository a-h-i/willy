import { eq } from "drizzle-orm";
import { companies } from "../db/schema";
import type { Tx } from "../jobs/queue";

/** Locks the company row FOR NO KEY UPDATE; false when it is missing or, with `skipLocked`, held. */
export async function lockCompany(
  tx: Tx,
  companyId: string,
  opts: { skipLocked?: boolean } = {},
): Promise<boolean> {
  const rows = await tx
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.id, companyId))
    .for("no key update", opts.skipLocked ? { skipLocked: true } : undefined);
  return rows.length > 0;
}
