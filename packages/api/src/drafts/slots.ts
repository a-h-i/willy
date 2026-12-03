import type { LeadSlots, SlotView } from "@willy/shared";
import { and, count, eq, inArray, isNull } from "drizzle-orm";
import { suggest } from "../contacts/addressee";
import { companies, contacts, drafts, fits, services } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { outdatedReasons } from "./outdated";
import { draftViews } from "./save";

const slotKey = (roleKind: string, slug: string) => `${roleKind}:${slug}`;

/** A lead's draft slots: the suggested ones in order, and the others that hold versions; null for an unknown lead. */
export async function leadSlots(
  db: DbOrTx,
  companyId: string,
  now: Date,
): Promise<LeadSlots | null> {
  const [company] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.id, companyId));
  if (!company) return null;
  const [suggestions, currents, totals] = await Promise.all([
    suggest(db, [companyId], now),
    draftViews(db, and(eq(drafts.companyId, companyId), isNull(drafts.supersededAt))),
    db
      .select({ roleKind: drafts.roleKind, slug: services.slug, versions: count() })
      .from(drafts)
      .innerJoin(services, eq(services.id, drafts.serviceId))
      .where(eq(drafts.companyId, companyId))
      .groupBy(drafts.roleKind, services.slug),
  ]);
  const suggestion = suggestions.get(companyId);
  const passing = new Map((suggestion?.passing ?? []).map((p) => [p.serviceId, p]));
  const passingSlugs = new Set([...passing.values()].map((p) => p.slug));
  const addressees = suggestion?.addressees ?? [];
  const [outdated, people, currentFits] = await Promise.all([
    outdatedReasons(
      db,
      currents.map((d) => d.id),
    ),
    addressees.length === 0
      ? []
      : db
          .select({ id: contacts.id, name: contacts.name })
          .from(contacts)
          .where(
            inArray(
              contacts.id,
              addressees.map((a) => a.contactId),
            ),
          ),
    db
      .select({ slug: services.slug, score: fits.score })
      .from(fits)
      .innerJoin(services, eq(services.id, fits.serviceId))
      .where(and(eq(fits.companyId, companyId), isNull(fits.supersededAt))),
  ]);
  const versionsOf = new Map(totals.map((t) => [slotKey(t.roleKind, t.slug), t.versions]));
  const currentOf = new Map(currents.map((d) => [slotKey(d.roleKind, d.service.slug), d]));
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  const scoreOf = new Map(currentFits.map((f) => [f.slug, f.score]));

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
