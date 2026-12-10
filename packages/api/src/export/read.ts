import type {
  CompanyDetail,
  ContactsView,
  Entry,
  LeadCard,
  LeadSlots,
  ReadyQuery,
  ServiceView,
} from "@willy/shared";
import { companyDetails } from "../companies/detail";
import { contactViews } from "../contacts/read";
import type { Db } from "../db/client";
import { slotsOf } from "../drafts/slots";
import { entriesOf } from "../entries/batch";
import { readyCards } from "../leads/lists";
import { databaseNow } from "../live/as-of";
import { listServices } from "../services/repo";

export interface ExportLead {
  card: LeadCard;
  detail: { company: CompanyDetail };
  contacts: ContactsView;
  slots: LeadSlots;
  entries: Entry[];
}

export interface ExportSnapshot {
  asOf: string;
  query: ReadyQuery;
  services: ServiceView[];
  leads: ExportLead[];
}

/** Every Ready lead the board shows for the query, with its Lead page data, read at one instant in a fixed number of statements. */
export async function readExport(
  db: Db,
  query: ReadyQuery,
  opts: { afterSnapshot?: () => Promise<void> } = {},
): Promise<ExportSnapshot> {
  return db.transaction(
    async (tx) => {
      const asOf = await databaseNow(tx);
      await opts.afterSnapshot?.();
      const now = new Date(asOf);
      const [cards, allServices] = await Promise.all([
        readyCards(tx, query, now),
        listServices(tx),
      ]);
      const ids = cards.map((c) => c.companyId);
      const [details, contacts, slots, entries] = await Promise.all([
        companyDetails(tx, ids),
        contactViews(tx, ids),
        slotsOf(tx, ids),
        entriesOf(tx, ids),
      ]);
      const leads = cards.flatMap((card): ExportLead[] => {
        const id = card.companyId;
        const company = details.get(id);
        const contactView = contacts.get(id);
        const slotView = slots.get(id);
        if (!company || !contactView || !slotView) return [];
        return [
          {
            card,
            detail: { company },
            contacts: contactView,
            slots: slotView,
            entries: entries.get(id) ?? [],
          },
        ];
      });
      return { asOf, query, services: allServices, leads };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
