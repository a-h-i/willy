import {
  type CitationView,
  type CompanyFacts,
  type ContactRole,
  type ContactView,
  type DraftChannels,
  FACT_SIGNAL_TYPES,
  type LeadDetail,
  type LeadResearchView,
  type LeadStatus,
  type OutdatedReason,
  type Signal,
  type SignalStrength,
  type SlotState,
  type SlotView,
  signalKey,
  truncate,
} from "@willy/shared";
import { inArray, sql } from "drizzle-orm";
import { listContacts } from "../contacts/read";
import type { Db } from "../db/client";
import { companyPages } from "../db/schema";
import { leadSlots } from "../drafts/slots";
import { getLead } from "../leads/read";
import type { ItemError } from "./items";
import type { BudgetCut, OverBudget, Truncation } from "./results";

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

const FULL_REST = "get_lead_context with one leadId and full: true";
const PAGE_REST = "not available over MCP; tell the user it is on the Lead page";
/** The suggested slots of each lead kept in full by the budget's slot cut. */
const SLOTS_KEPT = 6;

const draftsRest = (leadIds: string[]) => `get_drafts ${JSON.stringify({ leadIds })}`;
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

function researchOf(research: LeadResearchView, truncated: Truncation[]): BundleResearch {
  if (research.state !== "done") {
    return "reason" in research
      ? { state: research.state, reason: research.reason }
      : { state: research.state };
  }
  if (research.brief.length > BRIEF_CHARS) {
    truncated.push({
      what: "research brief",
      shown: BRIEF_CHARS,
      total: research.brief.length,
      rest: "the brief was cut at 6000 characters; the lead page's Research panel holds it whole",
    });
  }
  return {
    researchedAt: research.researchedAt,
    model: research.model,
    traits: research.traits,
    ...(research.traitsMissing ? { traitsMissing: true as const } : {}),
    thirdParty: {
      brief: truncate(research.brief, BRIEF_CHARS),
      sources: research.sources.map(({ n, url, title }) => ({ n, url, title })),
    },
  };
}

function signalsOf(lead: LeadDetail, pageText: Map<string, string>): BundleSignal[] {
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
  const ranked = all.toSorted(
    (a, b) =>
      Number(b.isCited) - Number(a.isCited) ||
      order(a.signal) - order(b.signal) ||
      b.signal.observedAt.localeCompare(a.signal.observedAt),
  );
  return ranked.map(({ signal, key, isCited }) => {
    const text =
      signal.type === "page"
        ? pageText.get(signal.url)
        : signal.type === "post"
          ? signal.evidence
          : undefined;
    return {
      key,
      type: signal.type,
      value: signal.value,
      url: signal.url,
      strength: signal.strength,
      ...(isCited ? { cited: true as const } : {}),
      ...(text ? { thirdParty: { excerpt: truncate(text, EXCERPT_CHARS), url: signal.url } } : {}),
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

function slotOf(slot: SlotView, withChannels: boolean): BundleSlot {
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
          ...(withChannels
            ? { channels: draft.channels }
            : { preview: draftPreview(draft.channels, PREVIEW_CHARS) }),
        }
      : {}),
  };
}

/** Each page's text cut to the excerpt length, by company and url, in one query. */
async function pageExcerpts(
  db: Db,
  companyIds: string[],
): Promise<Map<string, Map<string, string>>> {
  const rows = await db
    .select({
      companyId: companyPages.companyId,
      url: companyPages.url,
      text: sql<string>`left(${companyPages.text}, ${EXCERPT_CHARS})`,
    })
    .from(companyPages)
    .where(inArray(companyPages.companyId, companyIds));
  const out = new Map<string, Map<string, string>>();
  for (const r of rows) {
    const pages = out.get(r.companyId) ?? new Map<string, string>();
    pages.set(r.url, r.text);
    out.set(r.companyId, pages);
  }
  return out;
}

/** The lead bundles of the companies, in their order, from the Lead page's own reads; unknown companies are left out. */
export async function leadBundles(
  db: Db,
  companyIds: string[],
  now: Date,
  full: boolean,
): Promise<LeadBundle[]> {
  if (companyIds.length === 0) return [];
  const [excerpts, ...reads] = await Promise.all([
    pageExcerpts(db, companyIds),
    ...companyIds.map((id) =>
      Promise.all([getLead(db, id, now), listContacts(db, id, now), leadSlots(db, id, now)]),
    ),
  ]);
  const withChannels = channelSlots(companyIds.length);
  return reads.flatMap(([lead, people, slots], i) => {
    if (!lead || !people || !slots) return [];
    const truncated: Truncation[] = [];
    const cap = <T>(what: string, list: T[], max: number): T[] => {
      if (full || list.length <= max) return list;
      truncated.push({ what, shown: max, total: list.length, rest: FULL_REST });
      return list.slice(0, max);
    };
    const signals = cap(
      "signals",
      signalsOf(lead, excerpts.get(companyIds[i] as string) ?? new Map()),
      SIGNALS_SHOWN,
    );
    const contacts = cap("contacts", people.contacts.map(contactOf), CONTACTS_SHOWN);
    const suggested = slots.suggested.map((slot, n) => slotOf(slot, n < withChannels));
    const drafted = suggested.filter((s) => s.draftId !== null);
    const carried = drafted.filter((s) => s.channels !== undefined).length;
    if (carried < drafted.length) {
      truncated.push({
        what: "draft channels",
        shown: carried,
        total: drafted.length,
        rest: draftsRest([lead.company.id]),
      });
    }
    return [
      {
        company: {
          id: lead.company.id,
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
        research: researchOf(lead.research, truncated),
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

/** Removes the last item `drop` picks from the last bundle that has one; false when none has. */
function dropLast<T>(
  bundles: LeadBundle[],
  listOf: (b: LeadBundle) => T[],
  drop: (item: T) => boolean,
) {
  for (const bundle of bundles.toReversed()) {
    const list = listOf(bundle);
    const at = list.findLastIndex(drop);
    if (at >= 0) {
      list.splice(at, 1);
      return true;
    }
  }
  return false;
}

/** Removes the lead-level entries about `what`, which the result-level entry now speaks for. */
const dropOwn = (bundles: LeadBundle[], what: string) => {
  for (const b of bundles) b.truncated = b.truncated.filter((t) => t.what !== what);
};

/** The budget's cuts for a get_lead_context result, in order: research briefs to their first section, suggested slots' previews, full draft channels to previews (largest first), suggested slots past the first six of a lead, signals beyond the fit-cited ones, excerpts to 150 characters, contacts other than proposed addressees, then whole leads from the end. */
export function bundleCuts(result: ContextResult, full: boolean): BudgetCut<ContextResult>[] {
  const rest = full ? PAGE_REST : FULL_REST;
  const initial = bundlesIn(result);
  const ids = initial.map((b) => b.company.id);
  const before = (b: LeadBundle, what: string, shown: number) =>
    b.truncated.find((t) => t.what === what)?.total ?? shown;
  const signalTotal = sum(initial, (b) => before(b, "signals", b.signals.length));
  const contactTotal = sum(initial, (b) => before(b, "contacts", b.contacts.length));
  const withPreview = (b: LeadBundle) => b.slots.suggested.filter((s) => s.preview !== undefined);
  const previewTotal = sum(initial, (b) => withPreview(b).length);
  const withChannels = (b: LeadBundle) => b.slots.suggested.filter((s) => s.channels !== undefined);
  const draftedTotal = sum(initial, (b) => b.slots.suggested.filter((s) => s.draftId).length);
  const slotTotal = sum(initial, (b) => b.slots.suggested.length);
  const removed: string[] = [];

  const researched = (b: LeadBundle) => ("thirdParty" in b.research ? [b.research.thirdParty] : []);
  const briefTotal = sum(initial, (b) =>
    before(b, "research brief", researched(b)[0]?.brief.length ?? 0),
  );
  const briefs: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const long = bundles.flatMap(researched).filter((t) => t.brief.length > CUT_BRIEF_CHARS);
    const last = long.at(-1);
    if (!last) return null;
    last.brief = truncate(last.brief, CUT_BRIEF_CHARS);
    dropOwn(bundles, "research brief");
    return {
      what: "research brief",
      shown: CUT_BRIEF_CHARS,
      total: briefTotal,
      rest: `each brief cut to ${CUT_BRIEF_CHARS} characters, its sources kept; the lead page's Research panel holds it whole`,
    };
  };
  const previews: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const slot = bundles.flatMap(withPreview).at(-1);
    if (!slot) return null;
    delete slot.preview;
    return {
      what: "draft previews",
      shown: sum(bundles, (b) => withPreview(b).length),
      total: previewTotal,
      rest: draftsRest(ids),
    };
  };
  const channels: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const largest = bundles
      .flatMap(withChannels)
      .reduce<BundleSlot | null>(
        (best, s) =>
          best === null || JSON.stringify(s.channels).length > JSON.stringify(best.channels).length
            ? s
            : best,
        null,
      );
    if (!largest?.channels) return null;
    largest.preview = draftPreview(largest.channels, PREVIEW_CHARS);
    delete largest.channels;
    dropOwn(bundles, "draft channels");
    return {
      what: "draft channels",
      shown: sum(bundles, (b) => withChannels(b).length),
      total: draftedTotal,
      rest: draftsRest(ids),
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
      rest: draftsRest(ids),
    };
  };
  const signals: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    if (
      !dropLast(
        bundles,
        (b) => b.signals,
        (s) => !s.cited,
      )
    )
      return null;
    dropOwn(bundles, "signals");
    return {
      what: "signals",
      shown: sum(bundles, (b) => b.signals.length),
      total: signalTotal,
      rest,
    };
  };
  const excerpts: BudgetCut<ContextResult> = (r) => {
    const quoted = bundlesIn(r)
      .flatMap((b) => b.signals)
      .flatMap((s) => (s.thirdParty ? [s.thirdParty] : []));
    const long = quoted.filter((t) => t.excerpt.length > CUT_EXCERPT_CHARS);
    if (long.length === 0) return null;
    for (const t of long) t.excerpt = truncate(t.excerpt, CUT_EXCERPT_CHARS);
    return {
      what: "thirdParty",
      shown: quoted.length - long.length,
      total: quoted.length,
      rest: `each cut to ${CUT_EXCERPT_CHARS} characters; open its url`,
    };
  };
  const contacts: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    if (
      !dropLast(
        bundles,
        (b) => b.contacts,
        (c) => c.proposedFor.length === 0,
      )
    )
      return null;
    dropOwn(bundles, "contacts");
    return {
      what: "contacts",
      shown: sum(bundles, (b) => b.contacts.length),
      total: contactTotal,
      rest,
    };
  };
  const leads: BudgetCut<ContextResult> = (r) => {
    const bundles = bundlesIn(r);
    const last = bundles.at(-1);
    if (bundles.length < 2 || !last) return null;
    r.leads.splice(r.leads.lastIndexOf(last), 1);
    removed.unshift(last.company.id);
    return {
      what: "leads",
      shown: bundles.length - 1,
      total: initial.length,
      rest: `get_lead_context with leadIds ${JSON.stringify(removed)}`,
    };
  };
  return [briefs, previews, channels, slots, signals, excerpts, contacts, leads];
}
