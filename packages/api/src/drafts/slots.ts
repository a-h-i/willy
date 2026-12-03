import type { DraftView, LeadSlots, OutdatedReason, SlotView } from "@willy/shared";
import { and, count, eq, isNull } from "drizzle-orm";
import { type Suggestion, suggest } from "../contacts/addressee";
import { anyId } from "../db/any-id";
import { companies, contacts, drafts, fits, services } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx } from "../jobs/queue";
import { outdatedReasons } from "./outdated";
import { leadDraftViews } from "./save";

const slotKey = (roleKind: string, slug: string) => `${roleKind}:${slug}`;

interface SlotInputs {
  suggestion: Suggestion | undefined;
  currents: DraftView[];
  versionsOf: Map<string, number>;
  outdated: Map<string, OutdatedReason[]>;
  nameOf: Map<string, string>;
  scoreOf: Map<string, number>;
}

function slotsView({
  suggestion,
  currents,
  versionsOf,
  outdated,
  nameOf,
  scoreOf,
}: SlotInputs): LeadSlots {
  const passing = new Map((suggestion?.passing ?? []).map((p) => [p.serviceId, p]));
  const passingSlugs = new Set([...passing.values()].map((p) => p.slug));
  const addressees = suggestion?.addressees ?? [];
  const currentOf = new Map(currents.map((d) => [slotKey(d.roleKind, d.service.slug), d]));

  const view = (
    base: Pick<SlotView, "service" | "roleKind" | "addressee">,
    key: string,
  ): SlotView => {
    const current = currentOf.get(key) ?? null;
    const reasons = current ? (outdated.get(current.id) ?? []) : [];
    const state = !current ? "missing" : reasons.length > 0 ? "outdated" : "current";
    return { ...base, state, outdated: reasons, current, versions: versionsOf.get(key) ?? 0 };
  };

  const suggested: SlotView[] = [];
  const taken = new Set<string>();
  for (const a of addressees) {
    const service = passing.get(a.serviceId);
    if (!service) continue;
    const key = slotKey(a.roleKind, service.slug);
    taken.add(key);
    suggested.push(
      view(
        {
          service: {
            slug: service.slug,
            name: service.name,
            fitScore: service.fitScore,
            passing: true,
          },
          roleKind: a.roleKind,
          addressee: { id: a.contactId, name: nameOf.get(a.contactId) ?? "" },
        },
        key,
      ),
    );
  }
  const noLongerSuggested = currents
    .filter((d) => !taken.has(slotKey(d.roleKind, d.service.slug)))
    .map((d) =>
      view(
        {
          service: {
            ...d.service,
            fitScore: scoreOf.get(d.service.slug) ?? null,
            passing: passingSlugs.has(d.service.slug),
          },
          roleKind: d.roleKind,
          addressee: null,
        },
        slotKey(d.roleKind, d.service.slug),
      ),
    )
    .sort((a, b) => (b.current?.seq ?? 0) - (a.current?.seq ?? 0));
  return { suggested, noLongerSuggested };
}

/** Each lead's draft slots: the suggested ones in order, and the others that hold versions, in a fixed number of statements; unknown ids are absent. */
export async function slotsOf(
  db: DbOrTx,
  ids: string[],
  now: Date,
): Promise<Map<string, LeadSlots>> {
  const out = new Map<string, LeadSlots>();
  if (ids.length === 0) return out;
  const [found, suggestions, currents, totals, people, currentFits] = await Promise.all([
    db.select({ id: companies.id }).from(companies).where(anyId(companies.id, ids)),
    suggest(db, ids, now),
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
    db
      .select({ id: contacts.id, name: contacts.name })
      .from(contacts)
      .where(anyId(contacts.companyId, ids)),
    db
      .select({ companyId: fits.companyId, slug: services.slug, score: fits.score })
      .from(fits)
      .innerJoin(services, eq(services.id, fits.serviceId))
      .where(and(anyId(fits.companyId, ids), isNull(fits.supersededAt))),
  ]);
  const outdated = await outdatedReasons(
    db,
    currents.map((d) => d.view.id),
  );
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  const currentsBy = groupBy(currents, (d) => d.companyId);
  const viewsOf = (id: string) => (currentsBy.get(id) ?? []).map((d) => d.view);
  const totalsBy = groupBy(totals, (t) => t.companyId);
  const fitsBy = groupBy(currentFits, (f) => f.companyId);
  for (const { id } of found) {
    out.set(
      id,
      slotsView({
        suggestion: suggestions.get(id),
        currents: viewsOf(id),
        versionsOf: new Map(
          (totalsBy.get(id) ?? []).map((t) => [slotKey(t.roleKind, t.slug), t.versions]),
        ),
        outdated,
        nameOf,
        scoreOf: new Map((fitsBy.get(id) ?? []).map((f) => [f.slug, f.score])),
      }),
    );
  }
  return out;
}

/** A lead's draft slots: the suggested ones in order, and the others that hold versions; null for an unknown lead. */
export async function leadSlots(
  db: DbOrTx,
  companyId: string,
  now: Date,
): Promise<LeadSlots | null> {
  return (await slotsOf(db, [companyId], now)).get(companyId) ?? null;
}
