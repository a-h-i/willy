import type { Db } from "../src/db/client";
import { flowRuns } from "../src/db/schema";

/** Gives the company a facts run started at `at` with no step left, so its facts count as finished. */
export async function factsDone(db: Db, companyId: string, at: Date): Promise<void> {
  await db.insert(flowRuns).values({ companyId, startedAt: at });
}
