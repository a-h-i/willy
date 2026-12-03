import { createHash } from "node:crypto";
import {
  type Factor,
  type LeadCard,
  READY_FILTER_MAX,
  ServiceSlugSchema,
  SourceIdSchema,
} from "@willy/shared";
import { z } from "zod";
import { type SlotSummary, slotSummaries } from "../../drafts/summary";
import { storedIndustries } from "../../industry/read";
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
  score: number | null;
  scoreLine: string;
  topService: LeadCard["topService"];
  why: string | null;
  industries: string[];
  drafts: SlotSummary;
}

const factorLine = ({ name, value }: Factor) =>
  name === "fit" ? `fit ${Math.round(value)}` : `${name.replaceAll("_", " ")} ×${value.toFixed(1)}`;

/** A lead's card for an agent: ids, score with its breakdown in one line, top service, the why, its industry labels and the draft slot summary. */
export function leadBrief(card: LeadCard, summary: SlotSummary, industries: string[]): LeadBrief {
  return {
    leadId: card.companyId,
    name: card.name,
    domain: card.domain,
    status: card.status,
    score: card.score,
    scoreLine: card.breakdown.map(factorLine).join(" · "),
    topService: card.topService,
    why: card.why?.text ?? null,
    industries,
    drafts: summary,
  };
}

const BAD_CURSOR = `start again without cursor, with the same filters: get_ready_leads ${asJson({ services: ["pentest"] })}`;
const badCursor = () =>
  toolError("bad_cursor", "that cursor does not belong to this call", BAD_CURSOR);

type Filters = { q: string | undefined; services: string[]; sources: string[] };

const filterHash = ({ q, services, sources }: Filters) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        q: q ?? null,
        services: [...services].sort(),
        sources: [...sources].sort(),
      }),
    )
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
  description: `List the Ready leads — the companies willy rates best for our services — best first, as the board's Ready column shows them. Use it to pick leads to draft for. Each lead: leadId (its company id; the domain works too, in every tool), name, domain, score with its breakdown in one line, top service and its fit, the one-line reason, and its drafts (missing, outdated, current, no longer suggested, last saved). Filters work as on the board: q is a plain substring match on name and domain (for a name that may be misspelled, pass it to get_lead_brief as a leadId: its not_found lists the closest leads); services takes service slugs (the lead's top service is one of them); sources takes source ids from get_offer. Pages: limit (default 20, at most 25) and nextCursor; a cursor works only with the filters it came with. Not for a lead you already know (get_lead_brief) or for working on one (get_lead_context). Example: { "services": ["pentest"], "limit": 10 }.`,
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
    services: z
      .array(ServiceSlugSchema)
      .max(READY_FILTER_MAX)
      .optional()
      .describe("service slugs from get_offer; keeps leads whose top service is one of them"),
    sources: z
      .array(SourceIdSchema)
      .max(READY_FILTER_MAX)
      .optional()
      .describe("source ids from get_offer; keeps companies seen by one of them"),
    cursor: z
      .string()
      .max(1000)
      .optional()
      .describe("nextCursor of the previous page, with the same filters"),
    limit: z.number().int().min(1).max(25).default(20).describe("leads per page, at most 25"),
  }),
  example: { services: ["pentest"], limit: 10 },
  async handler({ q, services, sources, cursor, limit }, { db, now }) {
    const filters: Filters = {
      q: q || undefined,
      services: services ?? [],
      sources: sources ?? [],
    };
    const inner = cursor === undefined ? undefined : unwrapCursor(cursor, filters);
    if (inner === null) return badCursor();
    let page: Awaited<ReturnType<typeof listReady>>;
    try {
      page = await listReady(
        db,
        {
          ...(filters.q ? { q: filters.q } : {}),
          services: filters.services.length > 0 ? filters.services : undefined,
          sources: filters.sources.length > 0 ? filters.sources : undefined,
          ...(inner === undefined ? {} : { cursor: inner }),
          limit,
        },
        now,
      );
    } catch (error) {
      if (error instanceof BadCursorError) return badCursor();
      throw error;
    }
    const pageIds = page.items.map((card) => card.companyId);
    const [summaries, industries] = await Promise.all([
      slotSummaries(db, pageIds, now),
      storedIndustries(db, pageIds),
    ]);
    return toolResult({
      leads: page.items.map((card) => {
        const summary = summaries.get(card.companyId);
        const labels = (industries.get(card.companyId) ?? []).map((tag) => tag.label);
        return leadBrief(card, summary as SlotSummary, labels);
      }),
      nextCursor: page.nextCursor === null ? null : wrapCursor(page.nextCursor, filters),
    });
  },
});

export const getLeadBrief = defineTool({
  name: "get_lead_brief",
  title: "Lead briefs",
  description: `Quick look at leads you already know, by id or domain, in any status (also contacted ones): the same card get_ready_leads returns. Up to 25 leadIds. To work on a lead (draft, check a fit, find contacts) use get_lead_context. Example: { "leadIds": ["acme.example"] }.`,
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
    const [cards, summaries, industries] = await Promise.all([
      leadCards(db, companyIds, now),
      slotSummaries(db, companyIds, now),
      storedIndustries(db, companyIds),
    ]);
    const byId = new Map(cards.map((card) => [card.companyId, card]));
    const leads = [];
    for (const leadId of leadIds) {
      const card = byId.get(resolved.get(leadId)?.companyId ?? "");
      if (!card) {
        leads.push(await leadNotFound(db, leadId, "get_lead_brief"));
        continue;
      }
      const labels = (industries.get(card.companyId) ?? []).map((tag) => tag.label);
      leads.push(leadBrief(card, summaries.get(card.companyId) as SlotSummary, labels));
    }
    return toolResult({ leads });
  },
});
