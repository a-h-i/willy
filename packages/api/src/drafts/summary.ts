import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { suggest } from "../contacts/addressee";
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

const slotKey = (roleKind: string, serviceId: string) => `${roleKind}:${serviceId}`;

/** Each company's slot counts and its latest save, in a fixed number of queries; a company without suggested slots or drafts counts zeros. */
export async function slotSummaries(
  db: DbOrTx,
  companyIds: string[],
  now: Date,
): Promise<Map<string, SlotSummary>> {
  const out = new Map<string, SlotSummary>(
    companyIds.map((id) => [
      id,
      { missing: 0, outdated: 0, current: 0, noLongerSuggested: 0, lastSaved: null },
    ]),
  );
  if (companyIds.length === 0) return out;
  const [suggestions, currents] = await Promise.all([
    suggest(db, companyIds, now),
    db
      .select({
        id: drafts.id,
        companyId: drafts.companyId,
        roleKind: drafts.roleKind,
        serviceId: drafts.serviceId,
        by: users.name,
        via: drafts.via,
        at: drafts.createdAt,
      })
      .from(drafts)
      .innerJoin(users, eq(users.id, drafts.authorId))
      .where(and(inArray(drafts.companyId, companyIds), isNull(drafts.supersededAt)))
      .orderBy(desc(drafts.createdAt), desc(drafts.seq)),
  ]);
  const reasons = await outdatedReasons(
    db,
    currents.map((d) => d.id),
  );
  const draftOf = new Map(
    currents.map((d) => [`${d.companyId}:${slotKey(d.roleKind, d.serviceId)}`, d]),
  );
  const suggestedKeys = new Set<string>();

  for (const [companyId, summary] of out) {
    const suggestion = suggestions.get(companyId);
    for (const a of suggestion?.addressees ?? []) {
      const key = `${companyId}:${slotKey(a.roleKind, a.serviceId)}`;
      suggestedKeys.add(key);
      const draft = draftOf.get(key);
      if (!draft) summary.missing += 1;
      else if ((reasons.get(draft.id) ?? []).length > 0) summary.outdated += 1;
      else summary.current += 1;
    }
  }
  for (const [key, d] of draftOf) {
    const summary = out.get(d.companyId);
    if (!summary) continue;
    if (!suggestedKeys.has(key)) summary.noLongerSuggested += 1;
    if (summary.lastSaved === null) {
      summary.lastSaved = { by: d.by, via: d.via, at: d.at.toISOString() };
    }
  }
  return out;
}
