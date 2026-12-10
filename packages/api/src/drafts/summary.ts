import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { drafts, users } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { outdatedReasons } from "./outdated";

export interface SlotSummary {
  missing: number;
  outdated: number;
  current: number;
  noLongerSuggested: number;
  lastSaved: { by: string; via: string; at: string } | null;
}

/** Each company's counts of drafted slots, current or outdated, and its latest save, in a fixed number of queries; a company without drafts counts zeros. */
export async function slotSummaries(
  db: DbOrTx,
  companyIds: string[],
): Promise<Map<string, SlotSummary>> {
  const out = new Map<string, SlotSummary>(
    companyIds.map((id) => [
      id,
      { missing: 0, outdated: 0, current: 0, noLongerSuggested: 0, lastSaved: null },
    ]),
  );
  if (companyIds.length === 0) return out;
  const currents = await db
    .select({
      id: drafts.id,
      companyId: drafts.companyId,
      by: users.name,
      via: drafts.via,
      at: drafts.createdAt,
    })
    .from(drafts)
    .innerJoin(users, eq(users.id, drafts.authorId))
    .where(and(inArray(drafts.companyId, companyIds), isNull(drafts.supersededAt)))
    .orderBy(desc(drafts.createdAt), desc(drafts.seq));
  const reasons = await outdatedReasons(
    db,
    currents.map((d) => d.id),
  );
  for (const d of currents) {
    const summary = out.get(d.companyId);
    if (!summary) continue;
    if ((reasons.get(d.id) ?? []).length > 0) summary.outdated += 1;
    else summary.current += 1;
    if (summary.lastSaved === null) {
      summary.lastSaved = { by: d.by, via: d.via, at: d.at.toISOString() };
    }
  }
  return out;
}
