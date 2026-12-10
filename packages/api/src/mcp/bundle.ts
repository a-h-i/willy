import {
  type ContactRole,
  type ContactView,
  type DraftChannels,
  type DraftView,
  type LeadDetail,
  type LeadSlots,
  type LeadStatus,
  type OutdatedReason,
  type SlotState,
  type SlotView,
  truncate,
} from "@willy/shared";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { listContacts } from "../contacts/read";
import type { Db } from "../db/client";
import { contacts as contactRows, drafts } from "../db/schema";
import { draftViews } from "../drafts/save";
import { leadSlots } from "../drafts/slots";
import { getLead } from "../leads/read";
import type { ItemError } from "./items";
import type { BudgetCut, OverBudget, ToolCall, Truncation } from "./results";

const CONTACTS_SHOWN = 15;
const PREVIEW_CHARS = 200;
const OLD_PREVIEW_CHARS = 100;

/** The suggested slots of each lead kept in full by the budget's slot cut. */
const SLOTS_KEPT = 6;

/** The fields get_full returns, each a key of the bundle or a list it cuts. */
export const FULL_FIELDS = ["contacts", "slots", "drafts"] as const;
export type FullField = (typeof FULL_FIELDS)[number];

/** The characters of each field of one lead as get_full returns it. */
type FieldSizes = Record<FullField, number>;

/** Each bundled lead's field sizes, by company id. */
export type LeadSizes = Map<string, FieldSizes>;

/** The get_full call that returns the fields of one lead in full, with its size in tokens. */
const fullCall = (sizes: LeadSizes, leadId: string, fields: FullField[]): ToolCall => ({
  tool: "get_full",
  args: { leadId, fields },
  approxTokens: Math.round(fields.reduce((n, f) => n + (sizes.get(leadId)?.[f] ?? 0), 0) / 4),
});

/** One get_full call per lead. */
const fullCalls = (sizes: LeadSizes, leadIds: string[], fields: FullField[]) =>
  leadIds.map((id) => fullCall(sizes, id, fields));

const service = (s: { slug: string; name: string }) => ({ slug: s.slug, name: s.name });

export interface BundleContact {
  id: string;
  name: string;
  title: string | null;
  roleKinds: ContactRole[];
  email: string | null;
  knownPersonally: boolean;
  urls: { url: string; kind: string; verified: boolean; scrape: string; badges: string[] }[];
}

export interface BundleSlot {
  service: { slug: string; name: string };
  roleKind: ContactRole;
  addressee: { id: string; name: string } | null;
  state: SlotState;
  outdated: OutdatedReason[];
  draftId: string | null;
  versions: number;
  emailWords?: number;
  channels?: DraftChannels;
  preview?: string;
}

/** Everything an agent needs to work on one lead. */
export interface LeadBundle {
  company: { id: string; name: string; domain: string; status: LeadStatus };
  contacts: BundleContact[];
  slots: {
    suggested: BundleSlot[];
    noLongerSuggested: {
      service: { slug: string; name: string };
      roleKind: ContactRole;
      draftId: string;
      preview: string;
    }[];
  };
  truncated: Truncation[];
}

/** A draft's channels as one line of at most `max` characters: subject, body and notes, non-empty ones joined. */
export function draftPreview(channels: DraftChannels, max: number): string {
  const parts = [
    channels.email.subject,
    channels.email.body,
    channels.linkedinNote,
    channels.linkedinFollowup,
  ].filter((p) => p.trim() !== "");
  return truncate(parts.join(" · ").replace(/\s+/g, " ").trim(), max);
}

/** How many suggested slots of each lead carry their full channels. */
const channelSlots = (leads: number) => (leads === 1 ? 6 : 2);

const contactOf = (c: ContactView): BundleContact => ({
  id: c.id,
  name: c.name,
  title: c.title,
  roleKinds: c.roleKinds,
  email: c.email,
  knownPersonally: c.knownPersonally,
  urls: c.urls.map((u) => ({
    url: u.url,
    kind: u.kind,
    verified: u.verified,
    scrape: u.scrape,
    badges: u.sources.map((s) => s.label),
  })),
});

/** A slot with its current draft's channels, a preview of them, or neither. */
function slotOf(slot: SlotView, show: "channels" | "preview" | null): BundleSlot {
  const draft = slot.current;
  return {
    service: service(slot.service),
    roleKind: slot.roleKind,
    addressee: slot.addressee,
    state: slot.state,
    outdated: slot.outdated,
    draftId: draft?.id ?? null,
    versions: slot.versions,
    ...(draft
      ? {
          emailWords: draft.emailWords,
          ...(show === "channels"
            ? { channels: draft.channels }
            : show === "preview"
              ? { preview: draftPreview(draft.channels, PREVIEW_CHARS) }
              : {}),
        }
      : {}),
  };
}

/** The reads one lead's fields are built from. */
type LeadReads = {
  lead: LeadDetail;
  contacts: ContactView[];
  slots: LeadSlots;
  older: DraftView[];
};

/** One draft version as get_full returns it. */
const versionOf = (view: DraftView) => ({
  draftId: view.id,
  current: view.supersededAt === null,
  addressee: { id: view.contact.id, name: view.contact.name },
  createdAt: view.createdAt,
  channels: view.channels,
});

/** Every drafted slot of the lead, suggested ones first, each with all its versions newest first. */
const draftsOf = (slots: LeadSlots, older: DraftView[]) =>
  [
    ...slots.suggested.map((slot) => ({ slot, suggested: true })),
    ...slots.noLongerSuggested.map((slot) => ({ slot, suggested: false })),
  ].flatMap(({ slot, suggested }) => {
    const current = slot.current;
    if (!current) return [];
    const earlier = older.filter(
      (v) =>
        v.service.slug === slot.service.slug && v.roleKind === slot.roleKind && v.seq < current.seq,
    );
    return [
      {
        service: service(slot.service),
        roleKind: slot.roleKind,
        suggested,
        versions: [current, ...earlier].map(versionOf),
      },
    ];
  });

/** One field of the lead, in full. */
function fullField(reads: LeadReads, field: FullField): unknown {
  const { slots } = reads;
  switch (field) {
    case "contacts":
      return reads.contacts.map(contactOf);
    case "slots":
      return {
        suggested: slots.suggested.map((slot) => slotOf(slot, null)),
        noLongerSuggested: slots.noLongerSuggested.flatMap((slot) =>
          slot.current
            ? [
                {
                  service: service(slot.service),
                  roleKind: slot.roleKind,
                  draftId: slot.current.id,
                },
              ]
            : [],
        ),
      };
    case "drafts":
      return draftsOf(slots, reads.older);
  }
}

/** The named fields of one lead in full, in the order named, or null when the company has no lead. */
export async function leadFields(
  db: Db,
  companyId: string,
  now: Date,
  fields: FullField[],
): Promise<
  ({ lead: { id: string; name: string; domain: string } } & Record<string, unknown>) | null
> {
  const [lead, people, slots, older] = await Promise.all([
    getLead(db, companyId, now),
    listContacts(db, companyId),
    leadSlots(db, companyId),
    fields.includes("drafts")
      ? draftViews(db, and(eq(drafts.companyId, companyId), isNotNull(drafts.supersededAt)))
      : [],
  ]);
  if (!lead || !people || !slots) return null;
  const reads = { lead, contacts: people.contacts, slots, older };
  return {
    lead: { id: lead.company.id, name: lead.company.name, domain: lead.company.domain },
    ...Object.fromEntries(fields.map((f) => [f, fullField(reads, f)])),
  };
}

/** The get_full call for the fields of one lead, sized from a read of them; null when the company has no lead. */
export async function fullCallFor(
  db: Db,
  companyId: string,
  now: Date,
  fields: FullField[],
): Promise<ToolCall | null> {
  const found = await leadFields(db, companyId, now, fields);
  if (!found) return null;
  const chars = fields.reduce((n, f) => n + JSON.stringify(found[f]).length, 0);
  return {
    tool: "get_full",
    args: { leadId: companyId, fields },
    approxTokens: Math.round(chars / 4),
  };
}

/** A company's older draft versions as counts: how many, and their channels' and addressees' characters. */
type OlderDrafts = { count: number; chars: number };

/** The characters of an older version in get_full drafts besides its channels and addressee name. */
const VERSION_FRAME =
  `${JSON.stringify(
    versionOf({
      id: "00000000-0000-4000-8000-000000000000",
      contact: { id: "00000000-0000-4000-8000-000000000000", name: "" },
      createdAt: new Date(0).toISOString(),
      supersededAt: "x",
      channels: {},
    } as unknown as DraftView),
  )},`.length - "{}".length;

/** Each field's characters in full, older drafts counted from their sizes rather than read. */
function sizesOf(reads: LeadReads, older: OlderDrafts): FieldSizes {
  const sizes = Object.fromEntries(
    FULL_FIELDS.map((f) => [f, JSON.stringify(fullField(reads, f)).length]),
  ) as FieldSizes;
  sizes.drafts += older.chars + older.count * VERSION_FRAME;
  return sizes;
}

/** Each company's older draft versions as counts, in one query. */
async function olderDraftsOf(db: Db, companyIds: string[]): Promise<Map<string, OlderDrafts>> {
  const rows = await db
    .select({
      companyId: drafts.companyId,
      count: sql<number>`count(*)::int`,
      chars: sql<number>`sum(length(${drafts.channels}::text) + length(${contactRows.name}))::int`,
    })
    .from(drafts)
    .innerJoin(contactRows, eq(contactRows.id, drafts.contactId))
    .where(and(inArray(drafts.companyId, companyIds), isNotNull(drafts.supersededAt)))
    .groupBy(drafts.companyId);
  return new Map(rows.map((r) => [r.companyId, { count: r.count, chars: r.chars }]));
}

/** The lead bundles of the companies, in their order, from the Lead page's own reads, with each lead's field sizes; unknown companies are left out. */
export async function leadBundles(
  db: Db,
  companyIds: string[],
  now: Date,
): Promise<{ bundles: LeadBundle[]; sizes: LeadSizes }> {
  const sizes: LeadSizes = new Map();
  if (companyIds.length === 0) return { bundles: [], sizes };
  const [olderByCompany, ...reads] = await Promise.all([
    olderDraftsOf(db, companyIds),
    ...companyIds.map((id) =>
      Promise.all([getLead(db, id, now), listContacts(db, id), leadSlots(db, id)]),
    ),
  ]);
  const withChannels = channelSlots(companyIds.length);
  const bundles = reads.flatMap(([lead, people, slots]) => {
    if (!lead || !people || !slots) return [];
    const id = lead.company.id;
    sizes.set(
      id,
      sizesOf(
        { lead, contacts: people.contacts, slots, older: [] },
        olderByCompany.get(id) ?? { count: 0, chars: 0 },
      ),
    );
    const truncated: Truncation[] = [];
    const cut = (what: string, shown: number, total: number, fields: FullField[]) =>
      truncated.push({ what, shown, total, rest: fullCalls(sizes, [id], fields) });
    const cap = <T>(what: "contacts", list: T[], max: number): T[] => {
      if (list.length <= max) return list;
      cut(what, max, list.length, [what]);
      return list.slice(0, max);
    };
    const contacts = cap("contacts", people.contacts.map(contactOf), CONTACTS_SHOWN);
    const suggested = slots.suggested.map((slot, n) =>
      slotOf(slot, n < withChannels ? "channels" : "preview"),
    );
    const drafted = suggested.filter((s) => s.draftId !== null);
    const carried = drafted.filter((s) => s.channels !== undefined).length;
    if (carried < drafted.length) cut("draft channels", carried, drafted.length, ["drafts"]);
    return [
      {
        company: {
          id,
          name: lead.company.name,
          domain: lead.company.domain,
          status: lead.status,
        },
        contacts,
        slots: {
          suggested,
          noLongerSuggested: slots.noLongerSuggested.flatMap((slot) =>
            slot.current
              ? [
                  {
                    service: service(slot.service),
                    roleKind: slot.roleKind,
                    draftId: slot.current.id,
                    preview: draftPreview(slot.current.channels, OLD_PREVIEW_CHARS),
                  },
                ]
              : [],
          ),
        },
        truncated,
      },
    ];
  });
  return { bundles, sizes };
}

/** A get_lead_context result: the data note, each lead's bundle or refusal, and the budget's cuts. */
export type ContextResult = {
  note: string;
  leads: (LeadBundle | ItemError)[];
  truncated?: (Truncation | OverBudget)[];
};

const bundlesIn = (result: ContextResult) =>
  result.leads.filter((l): l is LeadBundle => "company" in l);

const sum = (list: LeadBundle[], count: (b: LeadBundle) => number) =>
  list.reduce((n, b) => n + count(b), 0);

/** Removes the last item `drop` picks from the last bundle that has one, and returns that bundle; null when none has. */
function dropLast<T>(
  bundles: LeadBundle[],
  listOf: (b: LeadBundle) => T[],
  drop: (item: T) => boolean,
): LeadBundle | null {
  for (const bundle of bundles.toReversed()) {
    const list = listOf(bundle);
    const at = list.findLastIndex(drop);
    if (at >= 0) {
      list.splice(at, 1);
      return bundle;
    }
  }
  return null;
}

/** Removes the lead-level entries about `what`, which the result-level entry now speaks for, and returns the leads that had one. */
const dropOwn = (bundles: LeadBundle[], what: string) => {
  const had = bundles.filter((b) => b.truncated.some((t) => t.what === what));
  for (const b of had) b.truncated = b.truncated.filter((t) => t.what !== what);
  return had.map((b) => b.company.id);
};

/** The budget's cuts for a get_lead_context result, in order: suggested slots' previews, full draft channels to previews (largest first), suggested slots past the first six of a lead, contacts from the end, then whole leads from the end. Each names the get_full calls that return what it cut. */
export function bundleCuts(result: ContextResult, sizes: LeadSizes): BudgetCut<ContextResult>[] {
  const initial = bundlesIn(result);
  const before = (b: LeadBundle, what: string, shown: number) =>
    b.truncated.find((t) => t.what === what)?.total ?? shown;
  const contactTotal = sum(initial, (b) => before(b, "contacts", b.contacts.length));
  const withPreview = (b: LeadBundle) => b.slots.suggested.filter((s) => s.preview !== undefined);
  const previewTotal = sum(initial, (b) => withPreview(b).length);
  const withChannels = (b: LeadBundle) => b.slots.suggested.filter((s) => s.channels !== undefined);
  const draftedTotal = sum(initial, (b) => b.slots.suggested.filter((s) => s.draftId).length);
  const slotTotal = sum(initial, (b) => b.slots.suggested.length);
  const removed: string[] = [];
  let removedChars = 0;

  const cutLeads = new Map<string, Set<string>>();
  /** Records the leads cut for `what` and returns the get_full calls for all of them, in result order. */
  const restFor = (what: string, ids: string[], fields: FullField[]) => {
    const cut = cutLeads.get(what) ?? new Set<string>();
    cutLeads.set(what, cut);
    for (const id of ids) cut.add(id);
    const leadIds = initial.map((b) => b.company.id).filter((id) => cut.has(id));
    return fullCalls(sizes, leadIds, fields);
  };
  const withBundle = <T>(bundles: LeadBundle[], listOf: (b: LeadBundle) => T[]) =>
    bundles.flatMap((bundle) => listOf(bundle).map((item) => ({ bundle, item })));

  const previews: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const last = withBundle(bundles, withPreview).at(-1);
    if (!last) return null;
    delete last.item.preview;
    return {
      what: "draft previews",
      shown: sum(bundles, (b) => withPreview(b).length),
      total: previewTotal,
      rest: restFor("draft previews", [last.bundle.company.id], ["drafts"]),
    };
  };
  const channels: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const size = (s: BundleSlot) => JSON.stringify(s.channels).length;
    const largest = withBundle(bundles, withChannels).reduce<{
      bundle: LeadBundle;
      item: BundleSlot;
    } | null>((best, s) => (best === null || size(s.item) > size(best.item) ? s : best), null);
    if (!largest?.item.channels) return null;
    largest.item.preview = draftPreview(largest.item.channels, PREVIEW_CHARS);
    delete largest.item.channels;
    const own = dropOwn(bundles, "draft channels");
    return {
      what: "draft channels",
      shown: sum(bundles, (b) => withChannels(b).length),
      total: draftedTotal,
      rest: restFor("draft channels", [...own, largest.bundle.company.id], ["drafts"]),
    };
  };
  const slots: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const cuttable = (s: BundleSlot, at: number) => at >= SLOTS_KEPT && s.draftId !== null;
    const bundle = bundles.findLast((b) => b.slots.suggested.some(cuttable));
    if (!bundle) return null;
    bundle.slots.suggested.splice(bundle.slots.suggested.findLastIndex(cuttable), 1);
    dropOwn(bundles, "draft channels");
    return {
      what: "suggested slots",
      shown: sum(bundles, (b) => b.slots.suggested.length),
      total: slotTotal,
      rest: restFor("suggested slots", [bundle.company.id], ["slots", "drafts"]),
    };
  };
  const contacts: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const cut = dropLast(
      bundles,
      (b) => b.contacts,
      () => true,
    );
    if (!cut) return null;
    const own = dropOwn(bundles, "contacts");
    return {
      what: "contacts",
      shown: sum(bundles, (b) => b.contacts.length),
      total: contactTotal,
      rest: restFor("contacts", [...own, cut.company.id], ["contacts"]),
    };
  };
  const leads: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const last = bundles.at(-1);
    if (bundles.length < 2 || !last) return null;
    r.leads.splice(r.leads.lastIndexOf(last), 1);
    removed.unshift(last.company.id);
    removedChars += JSON.stringify(last).length;
    return {
      what: "leads",
      shown: bundles.length - 1,
      total: initial.length,
      rest: [
        {
          tool: "get_lead_context",
          args: { leadIds: [...removed] },
          approxTokens: Math.round(removedChars / 4),
        },
      ],
    };
  };
  return [previews, channels, slots, contacts, leads];
}
