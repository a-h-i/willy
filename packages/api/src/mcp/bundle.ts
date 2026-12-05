import {
  type CitationView,
  type CompanyFacts,
  type ContactRole,
  type ContactView,
  type DraftChannels,
  type DraftView,
  FACT_SIGNAL_TYPES,
  type LeadDetail,
  type LeadResearchView,
  type LeadSlots,
  type LeadStatus,
  type OutdatedReason,
  type Signal,
  type SignalStrength,
  type SlotState,
  type SlotView,
  signalKey,
  truncate,
} from "@willy/shared";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { listContacts } from "../contacts/read";
import type { Db } from "../db/client";
import { companyPages, contacts as contactRows, drafts } from "../db/schema";
import { draftViews } from "../drafts/save";
import { leadSlots } from "../drafts/slots";
import { getLead } from "../leads/read";
import type { ItemError } from "./items";
import type { BudgetCut, OverBudget, ToolCall, Truncation } from "./results";

/** The most characters of page or post text one signal carries. */
const EXCERPT_CHARS = 300;
const CUT_EXCERPT_CHARS = 150;
const SIGNALS_SHOWN = 40;
const CONTACTS_SHOWN = 15;
const PREVIEW_CHARS = 200;
const OLD_PREVIEW_CHARS = 100;

/** The most characters of a research brief a bundle carries. */
const BRIEF_CHARS = 6000;
const CUT_BRIEF_CHARS = 1200;

/** The suggested slots of each lead kept in full by the budget's slot cut. */
const SLOTS_KEPT = 6;

/** The fields get_full returns, each a key of the bundle or a list it cuts. */
export const FULL_FIELDS = [
  "signals",
  "contacts",
  "research",
  "fits",
  "slots",
  "drafts",
  "excerpts",
] as const;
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

/** Text quoted from a page or post, with where it came from. */
export type ThirdParty = { excerpt: string; url: string };

export interface BundleSignal {
  key: string;
  type: Signal["type"];
  value: Signal["value"];
  url: string;
  strength: SignalStrength;
  cited?: true;
  thirdParty?: ThirdParty;
}

export interface BundleContact {
  id: string;
  name: string;
  title: string | null;
  roleKinds: ContactRole[];
  email: string | null;
  knownPersonally: boolean;
  urls: { url: string; kind: string; verified: boolean; scrape: string; badges: string[] }[];
  proposedFor: ContactView["proposedFor"];
}

type RankedService = {
  slug: string;
  name: string;
  ruleScore: number;
  threshold: number | null;
  adjustedFit: number | null;
} & ({ counts: true } | { whyNot: string });

type Sentence = { text: string; keys: string[] };

export interface BundleFit {
  service: { slug: string; name: string };
  score: number;
  adjustedScore: number;
  rationale: Sentence[];
  disqualifiers: Sentence[];
  trigger: string;
  model: string;
  at: string;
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

/** A lead's research: the brief, fenced as third-party data, with the traits read from it, or why there is none. */
export type BundleResearch =
  | {
      researchedAt: string;
      model: string;
      traits: { trait: string; answer: string; reason: string; sources: number[] }[];
      traitsMissing?: true;
      thirdParty: { brief: string; sources: { n: number; url: string; title: string }[] };
    }
  | { state: Exclude<LeadResearchView["state"], "done">; reason?: string };

/** Everything an agent needs to work on one lead. */
export interface LeadBundle {
  company: { id: string; name: string; domain: string; status: LeadStatus };
  industries: string[];
  facts: CompanyFacts & { sources: { fact: string; provider: string; urls: string[] }[] };
  signals: BundleSignal[];
  contacts: BundleContact[];
  services: RankedService[];
  fits: BundleFit[];
  research: BundleResearch;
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

const STRENGTH_ORDER: Record<SignalStrength, number> = { strong: 0, medium: 1, weak: 2 };

const citedKeys = (citations: CitationView[]) =>
  citations.map((c) => (c.source === "signal" ? c.key : `${c.source}:${c.url}`));

/** The research with its brief cut to `max` characters. */
function researchOf(research: LeadResearchView, max = Number.POSITIVE_INFINITY): BundleResearch {
  if (research.state !== "done") {
    return "reason" in research
      ? { state: research.state, reason: research.reason }
      : { state: research.state };
  }
  return {
    researchedAt: research.researchedAt,
    model: research.model,
    traits: research.traits,
    ...(research.traitsMissing ? { traitsMissing: true as const } : {}),
    thirdParty: {
      brief: truncate(research.brief, max),
      sources: research.sources.map(({ n, url, title }) => ({ n, url, title })),
    },
  };
}

type Ranked = { signal: Signal; key: string; isCited: boolean };

/** Every signal of the lead: fit-cited first, then by strength, newest first. */
function rankedSignals(lead: LeadDetail): Ranked[] {
  const cited = new Set(
    lead.fits.flatMap((f) =>
      [...f.latest.rationale, ...f.latest.disqualifiers].flatMap((s) => citedKeys(s.citations)),
    ),
  );
  const all = lead.company.signals
    .flatMap((group) => group.signals)
    .map((s) => {
      const key = signalKey(s);
      const isCited = cited.has(key) || (s.type === "page" && cited.has(`page:${s.url}`));
      return { signal: s, key, isCited };
    });
  const order = (s: Signal) => STRENGTH_ORDER[s.strength];
  return all.toSorted(
    (a, b) =>
      Number(b.isCited) - Number(a.isCited) ||
      order(a.signal) - order(b.signal) ||
      b.signal.observedAt.localeCompare(a.signal.observedAt),
  );
}

const signalOf = ({ signal, key, isCited }: Ranked): BundleSignal => ({
  key,
  type: signal.type,
  value: signal.value,
  url: signal.url,
  strength: signal.strength,
  ...(isCited ? { cited: true as const } : {}),
});

/** The page or post text quoted for a signal, when it has one. */
const textOf = (signal: Signal, pageText: Map<string, string>) =>
  signal.type === "page"
    ? pageText.get(signal.url)
    : signal.type === "post"
      ? signal.evidence
      : undefined;

/** The whole quoted text of each signal that has one. */
function excerptsOf(ranked: Ranked[], pageText: Map<string, string>) {
  return ranked.flatMap(({ signal, key }) => {
    const text = textOf(signal, pageText);
    return text ? [{ key, thirdParty: { excerpt: text, url: signal.url } }] : [];
  });
}

function signalsOf(ranked: Ranked[], pageText: Map<string, string>): BundleSignal[] {
  return ranked.map((r) => {
    const text = textOf(r.signal, pageText);
    return {
      ...signalOf(r),
      ...(text
        ? { thirdParty: { excerpt: truncate(text, EXCERPT_CHARS), url: r.signal.url } }
        : {}),
    };
  });
}

function factsOf(lead: LeadDetail): LeadBundle["facts"] {
  const latest = new Map<string, Signal>();
  for (const s of lead.company.signals.flatMap((g) => g.signals)) {
    if (!(FACT_SIGNAL_TYPES as readonly string[]).includes(s.type)) continue;
    const seen = latest.get(s.type);
    if (!seen || seen.observedAt < s.observedAt) latest.set(s.type, s);
  }
  const sources = [...latest.values()].flatMap((s) =>
    "sources" in s.value && "provider" in s.value
      ? [{ fact: s.type, provider: s.value.provider, urls: s.value.sources }]
      : [],
  );
  return { ...lead.facts, sources };
}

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
  proposedFor: c.proposedFor,
});

/** Every service with a rules evaluation or a fit: the ones that count in ranking best first, then the others with why not. */
function servicesOf(lead: LeadDetail): RankedService[] {
  const slugs = [
    ...new Set([
      ...lead.evaluations.map((e) => e.serviceSlug),
      ...lead.fits.map((f) => f.serviceSlug),
    ]),
  ];
  const ranked = slugs.map((slug): RankedService => {
    const ev = lead.evaluations.find((e) => e.serviceSlug === slug);
    const fit = lead.fits.find((f) => f.serviceSlug === slug);
    const base = {
      slug,
      name: ev?.serviceName ?? fit?.serviceName ?? slug,
      ruleScore: ev?.score ?? fit?.latest.ruleScore ?? 0,
      threshold: ev?.threshold ?? fit?.latest.rules?.threshold ?? null,
      adjustedFit: fit ? Math.round(fit.latest.adjustedScore) : null,
    };
    if (fit?.ranks) return { ...base, counts: true };
    const rulesFail = ev ? !ev.passed : fit ? !fit.rulesPass : true;
    const whyNot = rulesFail
      ? ev?.disqualified
        ? "a rule disqualifies it"
        : ev
          ? `rule score ${ev.score} below threshold ${ev.threshold}`
          : "rules not evaluated yet"
      : !fit
        ? "no fit yet"
        : fit.latest.disqualifiers.some((d) => d.counts)
          ? "the fit names a disqualifier"
          : "the service is not active";
    return { ...base, whyNot };
  });
  return ranked.toSorted(
    (a, b) =>
      Number("counts" in b) - Number("counts" in a) ||
      (b.adjustedFit ?? -1) - (a.adjustedFit ?? -1) ||
      b.ruleScore - a.ruleScore ||
      a.slug.localeCompare(b.slug),
  );
}

const fitOf = (f: LeadDetail["fits"][number]): BundleFit => ({
  service: { slug: f.serviceSlug, name: f.serviceName },
  score: f.latest.score,
  adjustedScore: Math.round(f.latest.adjustedScore),
  rationale: f.latest.rationale.map((s) => ({ text: s.text, keys: citedKeys(s.citations) })),
  disqualifiers: f.latest.disqualifiers.map((s) => ({
    text: s.text,
    keys: citedKeys(s.citations),
  })),
  trigger: f.latest.trigger,
  model: f.latest.model,
  at: f.latest.createdAt,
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
  pageText: Map<string, string>;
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
  const { lead, slots, pageText } = reads;
  switch (field) {
    case "signals":
      return rankedSignals(lead).map(signalOf);
    case "contacts":
      return reads.contacts.map(contactOf);
    case "research":
      return researchOf(lead.research);
    case "fits":
      return lead.fits.map(fitOf);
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
    case "excerpts":
      return excerptsOf(rankedSignals(lead), pageText);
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
  const [lead, people, slots, pages, older] = await Promise.all([
    getLead(db, companyId, now),
    listContacts(db, companyId, now),
    leadSlots(db, companyId, now),
    fields.includes("excerpts")
      ? db
          .select({ url: companyPages.url, text: companyPages.text })
          .from(companyPages)
          .where(eq(companyPages.companyId, companyId))
      : [],
    fields.includes("drafts")
      ? draftViews(db, and(eq(drafts.companyId, companyId), isNotNull(drafts.supersededAt)))
      : [],
  ]);
  if (!lead || !people || !slots) return null;
  const reads = {
    lead,
    contacts: people.contacts,
    slots,
    pageText: new Map(pages.map((p) => [p.url, p.text])),
    older,
  };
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

/** A company's pages as get_lead_context reads them: each text cut to the excerpt length, the length of the whole text as JSON, and whether the cut kept it whole. */
type Pages = { text: Map<string, string>; json: Map<string, number>; whole: Map<string, boolean> };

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

/** Each field's characters in full, page text and older drafts counted from their sizes rather than read. */
function sizesOf(reads: LeadReads, pages: Pages, older: OlderDrafts): FieldSizes {
  const sizes = Object.fromEntries(
    FULL_FIELDS.map((f) => [f, JSON.stringify(fullField(reads, f)).length]),
  ) as FieldSizes;
  for (const { signal } of rankedSignals(reads.lead)) {
    const json = signal.type === "page" ? pages.json.get(signal.url) : undefined;
    const shown = pages.text.get(signal.url);
    if (json !== undefined && shown !== undefined)
      sizes.excerpts += json - JSON.stringify(shown).length;
  }
  sizes.drafts += older.chars + older.count * VERSION_FRAME;
  return sizes;
}

/** The pages of each company, by company and url, in one query. */
async function pagesOf(db: Db, companyIds: string[]): Promise<Map<string, Pages>> {
  const rows = await db
    .select({
      companyId: companyPages.companyId,
      url: companyPages.url,
      text: sql<string>`left(${companyPages.text}, ${EXCERPT_CHARS})`,
      json: sql<number>`(length(to_json(${companyPages.text})::text)
        + length(${companyPages.text})
        - length(regexp_replace(${companyPages.text}, '[\\U00010000-\\U0010FFFF]', '', 'g')))::int`,
      whole: sql<boolean>`length(${companyPages.text}) <= ${EXCERPT_CHARS}`,
    })
    .from(companyPages)
    .where(inArray(companyPages.companyId, companyIds));
  const out = new Map<string, Pages>();
  for (const r of rows) {
    const pages = out.get(r.companyId) ?? { text: new Map(), json: new Map(), whole: new Map() };
    pages.text.set(r.url, r.text);
    pages.json.set(r.url, r.json);
    pages.whole.set(r.url, r.whole);
    out.set(r.companyId, pages);
  }
  return out;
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
  const [pagesByCompany, olderByCompany, ...reads] = await Promise.all([
    pagesOf(db, companyIds),
    olderDraftsOf(db, companyIds),
    ...companyIds.map((id) =>
      Promise.all([getLead(db, id, now), listContacts(db, id, now), leadSlots(db, id, now)]),
    ),
  ]);
  const withChannels = channelSlots(companyIds.length);
  const bundles = reads.flatMap(([lead, people, slots], i) => {
    if (!lead || !people || !slots) return [];
    const id = lead.company.id;
    const pages = pagesByCompany.get(companyIds[i] as string) ?? {
      text: new Map<string, string>(),
      json: new Map<string, number>(),
      whole: new Map<string, boolean>(),
    };
    const pageText = pages.text;
    const ranked = rankedSignals(lead);
    sizes.set(
      id,
      sizesOf(
        { lead, contacts: people.contacts, slots, pageText, older: [] },
        pages,
        olderByCompany.get(id) ?? { count: 0, chars: 0 },
      ),
    );
    const truncated: Truncation[] = [];
    const cut = (what: string, shown: number, total: number, fields: FullField[]) =>
      truncated.push({ what, shown, total, rest: fullCalls(sizes, [id], fields) });
    const cap = <T>(what: "signals" | "contacts", list: T[], max: number): T[] => {
      if (list.length <= max) return list;
      cut(what, max, list.length, [what]);
      return list.slice(0, max);
    };
    const signals = cap("signals", signalsOf(ranked, pageText), SIGNALS_SHOWN);
    const quoted = excerptsOf(ranked, pageText);
    const isWhole = (r: Ranked) =>
      r.signal.type === "page"
        ? pages.whole.get(r.signal.url) === true
        : (r.signal.evidence ?? "").length <= EXCERPT_CHARS;
    const whole = ranked
      .slice(0, signals.length)
      .filter((r) => textOf(r.signal, pageText) && isWhole(r)).length;
    if (whole < quoted.length) cut("excerpts", whole, quoted.length, ["excerpts"]);
    const contacts = cap("contacts", people.contacts.map(contactOf), CONTACTS_SHOWN);
    const suggested = slots.suggested.map((slot, n) =>
      slotOf(slot, n < withChannels ? "channels" : "preview"),
    );
    const drafted = suggested.filter((s) => s.draftId !== null);
    const carried = drafted.filter((s) => s.channels !== undefined).length;
    if (carried < drafted.length) cut("draft channels", carried, drafted.length, ["drafts"]);
    const research = researchOf(lead.research, BRIEF_CHARS);
    if (lead.research.state === "done" && lead.research.brief.length > BRIEF_CHARS) {
      cut("research brief", BRIEF_CHARS, lead.research.brief.length, ["research"]);
    }
    return [
      {
        company: {
          id,
          name: lead.company.name,
          domain: lead.company.domain,
          status: lead.status,
        },
        industries: lead.industries.map((tag) => tag.label),
        facts: factsOf(lead),
        signals,
        contacts,
        services: servicesOf(lead),
        fits: lead.fits.map(fitOf),
        research,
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

/** The budget's cuts for a get_lead_context result, in order: research briefs to their first section, suggested slots' previews, full draft channels to previews (largest first), suggested slots past the first six of a lead, signals beyond the fit-cited ones, excerpts to 150 characters, contacts other than proposed addressees, then whole leads from the end. Each names the get_full calls that return what it cut. */
export function bundleCuts(result: ContextResult, sizes: LeadSizes): BudgetCut<ContextResult>[] {
  const initial = bundlesIn(result);
  const before = (b: LeadBundle, what: string, shown: number) =>
    b.truncated.find((t) => t.what === what)?.total ?? shown;
  const signalTotal = sum(initial, (b) => before(b, "signals", b.signals.length));
  const contactTotal = sum(initial, (b) => before(b, "contacts", b.contacts.length));
  const excerptTotal = sum(initial, (b) =>
    before(b, "excerpts", b.signals.filter((s) => s.thirdParty).length),
  );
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

  const researched = (b: LeadBundle) => ("thirdParty" in b.research ? [b.research.thirdParty] : []);
  const briefTotal = sum(initial, (b) =>
    before(b, "research brief", researched(b)[0]?.brief.length ?? 0),
  );
  const briefs: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const last = withBundle(bundles, researched)
      .filter(({ item }) => item.brief.length > CUT_BRIEF_CHARS)
      .at(-1);
    if (!last) return null;
    last.item.brief = truncate(last.item.brief, CUT_BRIEF_CHARS);
    const own = dropOwn(bundles, "research brief");
    return {
      what: "research brief",
      shown: CUT_BRIEF_CHARS,
      total: briefTotal,
      rest: restFor("research brief", [...own, last.bundle.company.id], ["research"]),
    };
  };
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
  const signals: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const cut = dropLast(
      bundles,
      (b) => b.signals,
      (s) => !s.cited,
    );
    if (!cut) return null;
    const own = dropOwn(bundles, "signals");
    return {
      what: "signals",
      shown: sum(bundles, (b) => b.signals.length),
      total: signalTotal,
      rest: restFor("signals", [...own, cut.company.id], ["signals"]),
    };
  };
  const excerpts: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const quoted = withBundle(bundles, (b) =>
      b.signals.flatMap((s) => (s.thirdParty ? [s.thirdParty] : [])),
    );
    const long = quoted.filter(({ item }) => item.excerpt.length > CUT_EXCERPT_CHARS);
    if (long.length === 0) return null;
    for (const { item } of long) item.excerpt = truncate(item.excerpt, CUT_EXCERPT_CHARS);
    const own = dropOwn(bundles, "excerpts");
    return {
      what: "excerpts",
      shown: quoted.length - long.length,
      total: excerptTotal,
      rest: restFor(
        "excerpts",
        [...own, ...long.map(({ bundle }) => bundle.company.id)],
        ["excerpts"],
      ),
    };
  };
  const contacts: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const cut = dropLast(
      bundles,
      (b) => b.contacts,
      (c) => c.proposedFor.length === 0,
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
  return [briefs, previews, channels, slots, signals, excerpts, contacts, leads];
}
