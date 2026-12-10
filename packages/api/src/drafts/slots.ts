import type { DraftView, LeadSlots, OutdatedReason, SlotView } from "@willy/shared";
import { and, count, eq, isNull } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { companies, drafts, services } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx } from "../jobs/queue";
import { outdatedReasons } from "./outdated";
import { leadDraftViews } from "./save";

const slotKey = (roleKind: string, slug: string) => `${roleKind}:${slug}`;

function slotView(
  current: DraftView,
  versions: number,
  outdated: Map<string, OutdatedReason[]>,
): SlotView {
  const reasons = outdated.get(current.id) ?? [];
  return {
    service: { ...current.service, fitScore: null },
    roleKind: current.roleKind,
    addressee: { id: current.contact.id, name: current.contact.name },
    state: reasons.length > 0 ? "outdated" : "current",
    outdated: reasons,
    current,
    versions,
  };
}

/** Each lead's draft slots, the slots that have drafts with the latest saved first, in a fixed number of statements; unknown ids are absent. */
export async function slotsOf(db: DbOrTx, ids: string[]): Promise<Map<string, LeadSlots>> {
  const out = new Map<string, LeadSlots>();
  if (ids.length === 0) return out;
  const [found, currents, totals] = await Promise.all([
    db.select({ id: companies.id }).from(companies).where(anyId(companies.id, ids)),
    leadDraftViews(db, and(anyId(drafts.companyId, ids), isNull(drafts.supersededAt))),
    db
      .select({
        companyId: drafts.companyId,
        roleKind: drafts.roleKind,
        slug: services.slug,
        versions: count(),
      })
      .from(drafts)
      .innerJoin(services, eq(services.id, drafts.serviceId))
      .where(anyId(drafts.companyId, ids))
      .groupBy(drafts.companyId, drafts.roleKind, services.slug),
  ]);
  const outdated = await outdatedReasons(
    db,
    currents.map((d) => d.view.id),
  );
  const versionsOf = new Map(
    totals.map((t) => [`${t.companyId}:${slotKey(t.roleKind, t.slug)}`, t.versions]),
  );
  const currentsBy = groupBy(currents, (d) => d.companyId);
  for (const { id } of found) {
    const suggested = (currentsBy.get(id) ?? []).map(({ view }) =>
      slotView(
        view,
        versionsOf.get(`${id}:${slotKey(view.roleKind, view.service.slug)}`) ?? 0,
        outdated,
      ),
    );
    out.set(id, { suggested, noLongerSuggested: [] });
  }
  return out;
}

/** A lead's draft slots, the slots that have drafts with the latest saved first; null for an unknown lead. */
export async function leadSlots(db: DbOrTx, companyId: string): Promise<LeadSlots | null> {
  return (await slotsOf(db, [companyId])).get(companyId) ?? null;
}
