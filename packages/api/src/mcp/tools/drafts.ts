import type { ContactRole, DraftChannels, DraftView, OutdatedReason } from "@willy/shared";
import { and, eq, inArray, lt, or } from "drizzle-orm";
import { z } from "zod";
import { companies, drafts, services } from "../../db/schema";
import { outdatedReasons } from "../../drafts/outdated";
import { draftViews } from "../../drafts/save";
import { leadSlots } from "../../drafts/slots";
import { fullCallFor } from "../bundle";
import { asJson, type ItemError, itemError, LeadIdInput, leadNotFound } from "../items";
import { type ResolvedLead, resolveLeads } from "../leads";
import {
  guardBudget,
  RESULT_BUDGET,
  type ToolCall,
  type Truncation,
  toolError,
  toolResult,
} from "../results";
import { defineTool, READ_ONLY } from "../tool";

/** The most versions one get_drafts call returns. */
const MAX_VERSIONS = 20;
const DRAFT_NOT_FOUND_HINT =
  'draft ids come from get_lead_context: get_lead_context { "leadIds": ["<lead>"] }';
const EXAMPLE = { draftIds: ["3f0c2a9e-6b1d-4c8e-9a7f-2d5e8b1c4a60"], history: true };

type Lead = { id: string; name: string; domain: string };

/** A draft version as get_drafts returns it. */
interface VersionOut {
  draftId: string;
  lead: Lead;
  service: { slug: string; name: string };
  roleKind: ContactRole;
  addressee: { id: string; name: string };
  channels: DraftChannels;
  emailWords: number;
  author: string;
  via: string;
  model: string | null;
  fit: { score: number; at: string } | null;
  createdAt: string;
  current: boolean;
  outdated: OutdatedReason[];
  truncated?: Truncation;
}

type Entry = { view: DraftView; lead: Lead; history: boolean };
type NotFound = ItemError;
type DraftsResult = {
  drafts: VersionOut[];
  notFound?: NotFound[];
  truncated?: Truncation[];
};

const versionOut = ({ view, lead }: Entry, reasons: Map<string, OutdatedReason[]>): VersionOut => ({
  draftId: view.id,
  lead,
  service: view.service,
  roleKind: view.roleKind,
  addressee: { id: view.contact.id, name: view.contact.name },
  channels: view.channels,
  emailWords: view.emailWords,
  author: view.author.name,
  via: view.via,
  model: view.model,
  fit: view.fit ? { score: view.fit.score, at: view.fit.at } : null,
  createdAt: view.createdAt,
  current: view.supersededAt === null,
  outdated: reasons.get(view.id) ?? [],
});

/** The current versions of each lead's slots, suggested ones best first, then those no longer suggested. */
async function currentOfLeads(
  db: Parameters<typeof leadSlots>[0],
  leads: ResolvedLead[],
  now: Date,
): Promise<Entry[]> {
  const slots = await Promise.all(leads.map((l) => leadSlots(db, l.companyId, now)));
  return leads.flatMap((l, i) => {
    const found = slots[i];
    if (!found) return [];
    const lead = { id: l.companyId, name: l.name, domain: l.domain };
    return [...found.suggested, ...found.noLongerSuggested].flatMap((slot) =>
      slot.current ? [{ view: slot.current, lead, history: false }] : [],
    );
  });
}

/** The given versions with their leads, in the given order; unknown ids are left out. */
async function givenVersions(db: Parameters<typeof leadSlots>[0], ids: string[]): Promise<Entry[]> {
  const [views, owners] = await Promise.all([
    draftViews(db, inArray(drafts.id, ids)),
    db
      .select({
        id: drafts.id,
        lead: { id: companies.id, name: companies.name, domain: companies.domain },
      })
      .from(drafts)
      .innerJoin(companies, eq(companies.id, drafts.companyId))
      .where(inArray(drafts.id, ids)),
  ]);
  const viewOf = new Map(views.map((v) => [v.id, v]));
  const leadOf = new Map(owners.map((o) => [o.id, o.lead]));
  return ids.flatMap((id) => {
    const view = viewOf.get(id);
    const lead = leadOf.get(id);
    return view && lead ? [{ view, lead, history: false }] : [];
  });
}

/** Each entry followed by its slot's older versions, newest first, in one query. */
async function withHistory(
  db: Parameters<typeof leadSlots>[0],
  entries: Entry[],
): Promise<Entry[]> {
  if (entries.length === 0) return entries;
  const older = await draftViews(
    db,
    or(
      ...entries.map(({ view, lead }) =>
        and(
          eq(drafts.companyId, lead.id),
          eq(services.slug, view.service.slug),
          eq(drafts.roleKind, view.roleKind),
          lt(drafts.seq, view.seq),
        ),
      ),
    ),
  );
  return entries.flatMap((entry) => [
    entry,
    ...older
      .filter(
        (v) =>
          v.service.slug === entry.view.service.slug &&
          v.roleKind === entry.view.roleKind &&
          v.seq < entry.view.seq,
      )
      .map((view) => ({ view, lead: entry.lead, history: true })),
  ]);
}

const size = (result: DraftsResult) => JSON.stringify(result).length;

const slotOf = ({ view, lead }: Entry) => `${lead.id}:${view.service.slug}:${view.roleKind}`;

/** What get_drafts calls next: the get_full slots call of each lead it read, when it read more slots than one call lists. */
type Next = { history: boolean; slotCalls: Map<string, ToolCall> };

/** The result with the shown versions and the rest named in `truncated`: each remaining slot by its newest remaining version, at most one call's worth, then the leads whose other slots no call lists. */
function assemble(
  shown: VersionOut[],
  rest: Entry[],
  notFound: NotFound[],
  { history, slotCalls }: Next,
): DraftsResult {
  const result: DraftsResult = { drafts: shown };
  if (notFound.length > 0) result.notFound = notFound;
  if (rest.length === 0) return result;
  const seen = new Set<string>();
  const slots = rest.filter((e) => !seen.has(slotOf(e)) && seen.add(slotOf(e)));
  const listed = slots.slice(0, MAX_VERSIONS);
  const listedSlots = new Set(listed.map(slotOf));
  const returned = rest.filter((e) => listedSlots.has(slotOf(e)));
  const chars = returned.reduce((n, e) => n + JSON.stringify(versionOut(e, new Map())).length, 0);
  result.truncated = [
    {
      what: "versions",
      shown: shown.length,
      total: shown.length + rest.length,
      rest: [
        {
          tool: "get_drafts",
          args: { draftIds: listed.map((e) => e.view.id), ...(history ? { history } : {}) },
          approxTokens: Math.round(chars / 4),
        },
      ],
    },
  ];
  if (slots.length > listed.length) {
    const leads = [...new Set(slots.slice(listed.length).map((e) => e.lead.id))];
    result.truncated.push({
      what: "draftIds",
      shown: listed.length,
      total: slots.length,
      rest: leads.flatMap((id) => {
        const call = slotCalls.get(id);
        return call ? [call] : [];
      }),
    });
  }
  return result;
}

const channelChars = (c: DraftChannels) =>
  c.email.subject.length + c.email.body.length + c.linkedinNote.length + c.linkedinFollowup.length;

/** The version alone with its longest channel texts cut until the result fits the budget. */
function cutToBudget(
  version: VersionOut,
  rest: Entry[],
  notFound: NotFound[],
  next: Next,
  whole: ToolCall[],
): VersionOut {
  const total = channelChars(version.channels);
  const cutOf = (shown: number) => ({ what: "channels", shown, total, rest: whole });
  const cut: VersionOut = {
    ...version,
    channels: { ...version.channels, email: { ...version.channels.email } },
    truncated: cutOf(total),
  };
  const texts: [() => string, (t: string) => void][] = [
    [() => cut.channels.email.body, (t) => (cut.channels.email.body = t)],
    [() => cut.channels.linkedinFollowup, (t) => (cut.channels.linkedinFollowup = t)],
    [() => cut.channels.linkedinNote, (t) => (cut.channels.linkedinNote = t)],
    [() => cut.channels.email.subject, (t) => (cut.channels.email.subject = t)],
  ];
  for (;;) {
    const over = size(assemble([cut], rest, notFound, next)) - RESULT_BUDGET;
    if (over <= 0) return cut;
    const longest = texts.reduce((a, b) => (b[0]().length > a[0]().length ? b : a));
    const [get, set] = longest;
    if (get().length === 0) return cut;
    set(get().slice(0, Math.max(0, get().length - over - 16)));
    cut.truncated = cutOf(channelChars(cut.channels));
  }
}

export const getDrafts = defineTool({
  name: "get_drafts",
  title: "Drafts and versions",
  description: `Read drafts: the current version of every slot of up to 5 leads (leadIds), or up to 20 versions by draftIds — one of the two; history: true adds older versions newest first. Each version carries emailWords, the word count of its email body. At most 20 versions a call; the rest are listed under truncated. get_lead_context already carries the first slots' drafts — use this for the others, older versions, slots no longer suggested, or several leads; get_full with fields ["drafts"] returns one lead's drafts with every version whole, uncapped. Example: { "draftIds": ["…"], "history": true }.`,
  annotations: READ_ONLY,
  input: z.strictObject({
    leadIds: z
      .array(LeadIdInput)
      .min(1)
      .max(5)
      .optional()
      .describe("company ids or domains, from get_ready_leads; send this or draftIds"),
    draftIds: z
      .array(z.uuid())
      .min(1)
      .max(MAX_VERSIONS)
      .optional()
      .describe(
        "draft ids from get_lead_context's slots or an earlier get_drafts; send this or leadIds",
      ),
    history: z.boolean().optional().describe("true adds each slot's older versions, newest first"),
  }),
  example: EXAMPLE,
  async handler({ leadIds, draftIds, history = false }, { db, now, logger }) {
    if ((leadIds === undefined) === (draftIds === undefined)) {
      const message = "send exactly one of leadIds and draftIds";
      return toolError(
        "invalid",
        `\`leadIds\`, \`draftIds\`: ${message}`,
        `example: get_drafts ${asJson(EXAMPLE)}`,
        {
          fields: [
            { field: "leadIds", message },
            { field: "draftIds", message },
          ],
        },
      );
    }
    const notFound: NotFound[] = [];
    let selected: Entry[];
    if (leadIds) {
      const resolved = await resolveLeads(db, leadIds);
      const found: ResolvedLead[] = [];
      for (const leadId of leadIds) {
        const lead = resolved.get(leadId);
        if (!lead) notFound.push(await leadNotFound(db, leadId, "get_drafts"));
        else if (!found.some((f) => f.companyId === lead.companyId)) found.push(lead);
      }
      selected = await currentOfLeads(db, found, now);
    } else {
      const ids = [...new Set(draftIds)];
      selected = await givenVersions(db, ids);
      const known = new Set(selected.map((e) => e.view.id));
      for (const draftId of ids) {
        if (!known.has(draftId)) {
          notFound.push(
            itemError("not_found", `no draft with id ${draftId}`, DRAFT_NOT_FOUND_HINT, {
              draftId,
            }),
          );
        }
      }
    }
    const entries = history ? await withHistory(db, selected) : selected;
    const reasons = await outdatedReasons(
      db,
      entries.map((e) => e.view.id),
    );
    const leadIdsRead = [...new Set(entries.map((e) => e.lead.id))];
    const manySlots = new Set(entries.map(slotOf)).size > MAX_VERSIONS;
    const slotCalls = new Map<string, ToolCall>();
    for (const id of manySlots ? leadIdsRead : []) {
      const call = await fullCallFor(db, id, now, ["slots"]);
      if (call) slotCalls.set(id, call);
    }
    const next: Next = { history, slotCalls };
    const shown: VersionOut[] = [];
    for (const [i, entry] of entries.entries()) {
      if (shown.length === MAX_VERSIONS) break;
      const version = versionOut(entry, reasons);
      const rest = entries.slice(i + 1);
      if (size(assemble([...shown, version], rest, notFound, next)) <= RESULT_BUDGET) {
        shown.push(version);
      } else if (shown.length === 0) {
        const whole = await fullCallFor(db, version.lead.id, now, ["drafts"]);
        shown.push(cutToBudget(version, rest, notFound, next, whole ? [whole] : []));
      } else break;
    }
    const result = guardBudget(
      assemble(shown, entries.slice(shown.length), notFound, next),
      [],
      logger,
    );
    logger.debug(
      { draftIds: shown.map((v) => v.draftId), total: entries.length },
      "mcp drafts read",
    );
    return toolResult(result);
  },
});
