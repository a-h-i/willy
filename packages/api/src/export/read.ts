import type {
  CompanyDetail,
  CompanyFacts,
  ContactsView,
  Entry,
  FitIndustry,
  LeadCard,
  LeadFit,
  LeadResearchView,
  LeadSlots,
  ReadyQuery,
  ServiceEvaluationView,
  ServiceView,
} from "@willy/shared";
import { companyDetails } from "../companies/detail";
import { contactViews } from "../contacts/read";
import type { Db } from "../db/client";
import { slotsOf } from "../drafts/slots";
import { entriesOf } from "../entries/batch";
import { storedIndustries } from "../industry/read";
import { readyCards } from "../leads/lists";
import { leadEvaluations } from "../leads/read";
import { databaseNow } from "../live/as-of";
import { doneResearch } from "../research/view";
import { listServices } from "../services/repo";
import { getRankingWeights } from "../settings/repo";

export interface ExportLead {
  card: LeadCard;
  detail: {
    company: CompanyDetail;
    facts: CompanyFacts;
    fits: LeadFit[];
    evaluations: ServiceEvaluationView[];
    industries: FitIndustry[];
    research: Extract<LeadResearchView, { state: "done" }> | null;
  };
  contacts: ContactsView;
  slots: LeadSlots;
  entries: Entry[];
  flagged: Set<string>;
}

export interface ExportSnapshot {
  asOf: string;
  query: ReadyQuery;
  cutoff: number;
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
      const [cards, allServices, weights] = await Promise.all([
        readyCards(tx, query, now),
        listServices(tx),
        getRankingWeights(tx),
      ]);
      const ids = cards.map((c) => c.companyId);
      const [details, evaluations, contacts, slots, entries, industries, research] =
        await Promise.all([
          companyDetails(tx, ids),
          leadEvaluations(tx, ids, now),
          contactViews(tx, ids, now),
          slotsOf(tx, ids, now),
          entriesOf(tx, ids),
          storedIndustries(tx, ids),
          doneResearch(tx, ids),
        ]);
      const leads = cards.flatMap((card): ExportLead[] => {
        const id = card.companyId;
        const company = details.get(id);
        const evaluation = evaluations.get(id);
        const contactView = contacts.get(id);
        const slotView = slots.get(id);
        if (!company || !evaluation || !contactView || !slotView) return [];
        return [
          {
            card,
            detail: {
              company,
              facts: evaluation.facts,
              fits: evaluation.fits,
              evaluations: evaluation.evaluations,
              industries: (industries.get(id) ?? []).map(({ anchorId: _, ...tag }) => tag),
              research: research.get(id) ?? null,
            },
            contacts: contactView,
            slots: slotView,
            entries: entries.get(id) ?? [],
            flagged: evaluation.flagged,
          },
        ];
      });
      return { asOf, query, cutoff: weights.qualifyCutoff, services: allServices, leads };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
