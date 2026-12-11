import { createHash } from "node:crypto";
import {
  type LeadCard,
  PipelineIdSchema,
  READY_CUTOFF_DEFAULT,
  READY_FILTER_MAX,
} from "@willy/shared";
import { z } from "zod";
import { type SlotSummary, slotSummaries } from "../../drafts/summary";
import { leadCards, listReady } from "../../leads/lists";
import { BadCursorError } from "../../pagination";
import { asJson, leadNotFound } from "../items";
import { resolveLeads } from "../leads";
import { toolError, toolResult } from "../results";
import { defineTool, READ_ONLY } from "../tool";

export interface LeadBrief {
  leadId: string;
  name: string;
  domain: string;
  status: LeadCard["status"];
  readiness: { service: { slug: string; name: string }; score: number; disqualified: boolean }[];
  drafts: SlotSummary;
}

/** A lead's card for an agent: ids, status, its score per service and the draft slot summary. */
export function leadBrief(card: LeadCard, summary: SlotSummary): LeadBrief {
  return {
    leadId: card.companyId,
    name: card.name,
    domain: card.domain,
    status: card.status,
    readiness: card.readiness,
    drafts: summary,
  };
}

const BAD_CURSOR = `start again without cursor, with the same filters: get_ready_leads ${asJson({ limit: 10 })}`;
const badCursor = () =>
  toolError("bad_cursor", "that cursor does not belong to this call", BAD_CURSOR);

type Filters = { q: string | undefined; foundBy: string[]; cutoff: number };

const filterHash = ({ q, foundBy, cutoff }: Filters) =>
  createHash("sha256")
    .update(JSON.stringify({ q: q ?? null, foundBy: [...foundBy].sort(), cutoff }))
    .digest("hex")
    .slice(0, 16);

const WrappedCursor = z.object({ f: z.string(), c: z.string() });

/** The listReady cursor inside an MCP cursor made for the same filters, or null. */
function unwrapCursor(cursor: string, filters: Filters): string | null {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(cursor, "base64url").toString());
  } catch {
    return null;
  }
  const wrapped = WrappedCursor.safeParse(payload);
  return wrapped.success && wrapped.data.f === filterHash(filters) ? wrapped.data.c : null;
}

const wrapCursor = (inner: string, filters: Filters) =>
  Buffer.from(JSON.stringify({ f: filterHash(filters), c: inner })).toString("base64url");

export const getReadyLeads = defineTool({
  name: "get_ready_leads",
  title: "Ready leads",
  description: `List the Ready leads, best score first, as the board's Ready column shows them. Ready = leads a team member moved to Ready, plus new leads whose best score for an active service is at or above cutoff (willy never moves a lead's status). Use it to pick leads to draft for. Each lead: leadId (its company id; the domain works too, in every tool), name, domain, status, readiness (each active service with its score, best first) and its drafts (outdated, current, last saved). cutoff (0 to 100, default ${READY_CUTOFF_DEFAULT}) is the score a new lead needs. Filters work as on the board: q is a plain substring match on name and domain (for a name that may be misspelled, pass it to get_lead_brief as a leadId: its not_found lists the closest leads); foundBy takes pipeline ids from get_offer. Pages: limit (default 20, at most 25) and nextCursor; a cursor works only with the filters it came with. Not for a lead you already know (get_lead_brief) or for working on one (get_lead_context). Example: { "limit": 10 }.`,
  annotations: READ_ONLY,
  input: z.strictObject({
    q: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe(
        "a plain substring match on a company's name or domain; for a possibly misspelled name use get_lead_brief, whose not_found lists the closest leads",
      ),
    foundBy: z
      .array(PipelineIdSchema)
      .max(READY_FILTER_MAX)
      .optional()
      .describe("pipeline ids from get_offer; keeps companies one of them found"),
    cutoff: z
      .number()
      .int()
      .min(0)
      .max(100)
      .default(READY_CUTOFF_DEFAULT)
      .describe("the score a new lead needs to be Ready, 0 to 100"),
    cursor: z
      .string()
      .max(1000)
      .optional()
      .describe("nextCursor of the previous page, with the same filters"),
    limit: z.number().int().min(1).max(25).default(20).describe("leads per page, at most 25"),
  }),
  example: { limit: 10 },
  async handler({ q, foundBy, cutoff, cursor, limit }, { db, now }) {
    const filters: Filters = { q: q || undefined, foundBy: foundBy ?? [], cutoff };
    const inner = cursor === undefined ? undefined : unwrapCursor(cursor, filters);
    if (inner === null) return badCursor();
    let page: Awaited<ReturnType<typeof listReady>>;
    try {
      page = await listReady(
        db,
        {
          ...(filters.q ? { q: filters.q } : {}),
          foundBy: filters.foundBy.length > 0 ? filters.foundBy : undefined,
          ...(inner === undefined ? {} : { cursor: inner }),
          cutoff,
          limit,
        },
        now,
      );
    } catch (error) {
      if (error instanceof BadCursorError) return badCursor();
      throw error;
    }
    const pageIds = page.items.map((card) => card.companyId);
    const summaries = await slotSummaries(db, pageIds);
    return toolResult({
      leads: page.items.map((card) =>
        leadBrief(card, summaries.get(card.companyId) as SlotSummary),
      ),
      nextCursor: page.nextCursor === null ? null : wrapCursor(page.nextCursor, filters),
    });
  },
});

export const getLeadBrief = defineTool({
  name: "get_lead_brief",
  title: "Lead briefs",
  description: `Quick look at leads you already know, by id or domain, in any status (also contacted ones): the same card get_ready_leads returns, with its readiness. Up to 25 leadIds. To work on a lead (draft, find contacts) use get_lead_context. Example: { "leadIds": ["acme.example"] }.`,
  annotations: READ_ONLY,
  input: z.strictObject({
    leadIds: z
      .array(z.string().trim().min(1).max(300))
      .min(1)
      .max(25)
      .describe("company ids or domains, from get_ready_leads"),
  }),
  example: { leadIds: ["acme.example"] },
  async handler({ leadIds }, { db, now }) {
    const resolved = await resolveLeads(db, leadIds);
    const companyIds = [
      ...new Set([...resolved.values()].flatMap((r) => (r ? [r.companyId] : []))),
    ];
    const [cards, summaries] = await Promise.all([
      leadCards(db, companyIds, now),
      slotSummaries(db, companyIds),
    ]);
    const byId = new Map(cards.map((card) => [card.companyId, card]));
    const leads = [];
    for (const leadId of leadIds) {
      const card = byId.get(resolved.get(leadId)?.companyId ?? "");
      if (!card) {
        leads.push(await leadNotFound(db, leadId, "get_lead_brief"));
        continue;
      }
      leads.push(leadBrief(card, summaries.get(card.companyId) as SlotSummary));
    }
    return toolResult({ leads });
  },
});
