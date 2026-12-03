import {
  type CompanyFacts,
  citationLabels,
  companyFacts,
  FACT_SIGNAL_TYPES,
  type Factor,
  factSignalsOf,
  type LeadStatus,
  PERSON_SIGNAL_TYPES,
  type Verdict,
  type Why,
} from "@willy/shared";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import {
  type CitationSnapshot,
  companies,
  companySources,
  type FitSentence,
  fits,
  leads,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
  sources,
} from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { getRankingWeights } from "../settings/repo";
import { isProspect } from "./prospect";
import {
  citedSignalKeys,
  type FitRow,
  type FitState,
  fitState,
  flaggedOf,
  type RuleResult,
  rankLead,
  willyVerdict,
} from "./rank";

type ServiceRow = typeof services.$inferSelect;

export interface CompanyData {
  id: string;
  name: string;
  domain: string;
  stored: { status: LeadStatus; reason: Verdict | null; at: Date; userActedAt: Date | null };
  results: RuleResult[];
  fits: FitRow[];
  flagged: Set<string>;
  firstSeen: Map<string, Date>;
  facts: CompanyFacts;
  sources: { name: string; weight: number }[];
  labels: Map<string, string>;
}

export interface Assessment {
  verdict: ReturnType<typeof willyVerdict>;
  score: number | null;
  breakdown: Factor[];
  fitStates: FitState[];
  topFit: FitRow | undefined;
  ruleScore: number;
  newestFitAt: number;
}

function group<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = out.get(key);
    if (list) list.push(row);
    else out.set(key, [row]);
  }
  return out;
}

/** The leads' stored data, for the given companies or for every company with a lead. */
export async function loadCompanies(db: DbOrTx, ids?: string[]): Promise<CompanyData[]> {
  if (ids?.length === 0) return [];
  const scoped = (column: PgColumn) => (ids ? inArray(column, ids) : undefined);
  const [rows, results, currentFits, flags, firstSeen, links, factRows, posts] = await Promise.all([
    db
      .select({ company: companies, lead: leads })
      .from(companies)
      .leftJoin(leads, eq(leads.companyId, companies.id))
      .where(ids ? inArray(companies.id, ids) : isNotNull(leads.companyId)),
    db.select().from(ruleResults).where(scoped(ruleResults.companyId)),
    db
      .select()
      .from(fits)
      .where(and(isNull(fits.supersededAt), scoped(fits.companyId))),
    db.select().from(signalFlags).where(scoped(signalFlags.companyId)),
    db.select().from(signalFirstSeen).where(scoped(signalFirstSeen.companyId)),
    db
      .select({
        companyId: companySources.companyId,
        facts: companySources.facts,
        name: sources.name,
        weight: sources.weight,
      })
      .from(companySources)
      .innerJoin(sources, eq(sources.id, companySources.sourceId))
      .where(scoped(companySources.companyId))
      .orderBy(desc(sources.weight), sources.name),
    db
      .select({ companyId: signals.companyId, type: signals.type, value: signals.value })
      .from(signals)
      .where(
        and(
          scoped(signals.companyId),
          inArray(signals.type, [...FACT_SIGNAL_TYPES]),
          isNotNull(signals.key),
          sql`NOT EXISTS (SELECT 1 FROM ${signalFlags} WHERE ${signalFlags.companyId} = ${signals.companyId} AND ${signalFlags.signalKey} = ${signals.key})`,
        ),
      )
      .orderBy(asc(signals.key), desc(signals.observedAt)),
    db
      .select({
        companyId: signals.companyId,
        key: signals.key,
        publishedAt: sql<string>`${signals.value}->>'publishedAt'`,
      })
      .from(signals)
      .where(
        and(
          scoped(signals.companyId),
          eq(signals.type, "post"),
          isNotNull(signals.key),
          sql`${signals.value} ? 'publishedAt'`,
        ),
      ),
  ]);
  const factsBy = group(factRows, (r) => r.companyId);
  const resultsBy = group(results, (r) => r.companyId);
  const fitsBy = group(currentFits, (f) => f.companyId);
  const flagsBy = group(flags, (f) => f.companyId);
  // A post's publication date comes after its first-seen row, so it wins in the map below.
  const seenBy = group(
    [
      ...firstSeen,
      ...posts.map((p) => ({
        companyId: p.companyId,
        key: p.key as string,
        firstSeenAt: new Date(p.publishedAt),
      })),
    ],
    (f) => f.companyId,
  );
  const linksBy = group(links, (l) => l.companyId);
  return rows.map(({ company, lead }) => ({
    id: company.id,
    name: company.name,
    domain: company.domain,
    stored: {
      status: lead?.status ?? "new",
      reason: lead?.statusReason ?? null,
      at: lead?.statusAt ?? company.firstSeenAt,
      userActedAt: lead?.userActedAt ?? null,
    },
    results: resultsBy.get(company.id) ?? [],
    fits: fitsBy.get(company.id) ?? [],
    flagged: new Set((flagsBy.get(company.id) ?? []).map((f) => f.signalKey)),
    firstSeen: new Map((seenBy.get(company.id) ?? []).map((s) => [s.key, s.firstSeenAt])),
    facts: companyFacts(
      linksBy.get(company.id) ?? [],
      factSignalsOf(factsBy.get(company.id) ?? []),
    ),
    sources: (linksBy.get(company.id) ?? []).map((l) => ({ name: l.name, weight: l.weight })),
    labels: new Map(),
  }));
}

export function snapshotOf(fit: FitRow, key: string): CitationSnapshot | undefined {
  return fit.citations.find((c) => c.key === key);
}

/** When a cited or matched key was first seen: a post's publication date or the first-seen table, else the fit snapshot's observation. */
function firstSeenOf(data: CompanyData, fit: FitRow | undefined, key: string): Date | undefined {
  const seen = data.firstSeen.get(key);
  if (seen) return seen;
  const snap = fit ? snapshotOf(fit, key) : undefined;
  return snap?.source === "signal" ? new Date(snap.observedAt) : undefined;
}

/** Fills each company's signal labels, which only the breakdown of a shown lead needs. */
export async function attachLabels(db: DbOrTx, list: CompanyData[]): Promise<void> {
  if (list.length === 0) return;
  const rows = await db
    .selectDistinctOn([signals.companyId, signals.key], {
      companyId: signals.companyId,
      key: signals.key,
      type: signals.type,
      value: signals.value,
    })
    .from(signals)
    .where(
      and(
        isNotNull(signals.key),
        inArray(
          signals.companyId,
          list.map((d) => d.id),
        ),
      ),
    )
    .orderBy(signals.companyId, signals.key, desc(signals.observedAt));
  const byCompany = group(rows, (r) => r.companyId);
  for (const data of list) {
    for (const r of byCompany.get(data.id) ?? []) data.labels.set(r.key as string, signalLabel(r));
  }
}

/** A short name for a signal, e.g. "job post 'Platform Engineer'". */
function signalLabel(s: { type: string; value: unknown }): string {
  const type = s.type.replace(/_/g, " ");
  const value = s.value as Record<string, unknown>;
  if (s.type === "job_post" || s.type === "post") return `${type} '${String(value.title)}'`;
  const name = Object.values(value).find((v) => typeof v === "string");
  return name ? `${type} ${name}` : type;
}

const UNDATED_KEY_PREFIXES = [...FACT_SIGNAL_TYPES, ...PERSON_SIGNAL_TYPES].map((t) => `${t}:`);

/** The newest first-seen among the best fit's cited and matched signals that are neither flagged nor facts or leaders, with the signal's name. */
function newestEvidence(data: CompanyData, serviceId: string): { at: Date; label: string } | null {
  const fit = data.fits.find((f) => f.serviceId === serviceId);
  const result = data.results.find((r) => r.serviceId === serviceId);
  const flagged = fit ? flaggedOf(fit) : new Set<string>();
  const keys = [
    ...(fit ? citedSignalKeys(fit) : []),
    ...(result?.matches.flatMap((m) => m.signalKeys) ?? []),
  ].filter((k) => !flagged.has(k) && !UNDATED_KEY_PREFIXES.some((p) => k.startsWith(p)));
  let newest: { at: Date; label: string } | null = null;
  for (const key of keys) {
    const at = firstSeenOf(data, fit, key);
    if (at && (!newest || at > newest.at)) newest = { at, label: labelOf(data, fit, key) };
  }
  return newest;
}

function labelOf(data: CompanyData, fit: FitRow | undefined, key: string): string {
  const known = data.labels.get(key);
  if (known) return known;
  const snap = fit ? snapshotOf(fit, key) : undefined;
  return snap?.source === "signal" ? signalLabel(snap) : key;
}

export function assess(
  data: CompanyData,
  catalog: ServiceRow[],
  weights: Awaited<ReturnType<typeof getRankingWeights>>,
  now: Date,
  onlyService?: string,
): Assessment {
  const keep = (serviceId: string) => !onlyService || serviceId === onlyService;
  const results = data.results.filter((r) => keep(r.serviceId));
  const currentFits = data.fits.filter((f) => keep(f.serviceId));
  const serviceOf = new Map(catalog.map((s) => [s.id, s]));
  const fitStates = currentFits.flatMap((fit) => {
    const service = serviceOf.get(fit.serviceId);
    return service
      ? [
          fitState(
            fit,
            results.find((r) => r.serviceId === fit.serviceId),
            service,
            flaggedOf(fit),
          ),
        ]
      : [];
  });
  const ranked = rankLead({
    fits: fitStates,
    services: catalog,
    sources: data.sources,
    facts: data.facts,
    newestEvidence: (serviceId) => newestEvidence(data, serviceId),
    weights,
    now,
  });
  const topFit = currentFits.find((f) => f.serviceId === ranked.topServiceId);
  const topState = fitStates.find((f) => f.serviceId === ranked.topServiceId);
  return {
    verdict: willyVerdict(results, fitStates, weights.qualifyCutoff),
    score: ranked.score,
    breakdown: ranked.breakdown,
    fitStates,
    topFit,
    ruleScore: topState?.ruleScore ?? Math.max(0, ...results.map((r) => r.score)),
    newestFitAt: Math.max(0, ...currentFits.map((f) => f.createdAt.getTime())),
  };
}

/** The first cited rationale sentence with its first citation's label, else the first sentence marked uncited. */
export function whyOf(rationale: FitSentence[]): Why | null {
  const cited = rationale.find((s) => s.citationKeys.length > 0);
  const key = cited?.citationKeys[0];
  if (cited && key) {
    return {
      text: cited.text,
      uncited: false,
      label: citationLabels(rationale).get(key) ?? null,
      key,
    };
  }
  const first = rationale[0];
  return first ? { text: first.text, uncited: true, label: null, key: null } : null;
}

export interface LeadAssessment {
  verdict: ReturnType<typeof willyVerdict>;
  score: number | null;
  breakdown: Factor[];
  topServiceId: string | null;
  why: Why | null;
}

/** One company's verdict and rank from its stored rules, fits, flags and sources; null when the company does not exist. */
export async function assessCompany(
  db: DbOrTx,
  companyId: string,
  now: Date,
): Promise<LeadAssessment | null> {
  const [weights, catalog, [data]] = await Promise.all([
    getRankingWeights(db),
    db.select().from(services),
    loadCompanies(db, [companyId]),
  ]);
  if (!data) return null;
  await attachLabels(db, [data]);
  const a = assess(data, catalog, weights, now);
  return {
    verdict: a.verdict,
    score: a.score,
    breakdown: a.breakdown,
    topServiceId: a.topFit?.serviceId ?? null,
    why: a.topFit ? whyOf(a.topFit.rationale) : null,
  };
}

/** An active service whose current fit counts in ranking and reaches the ranking cutoff. */
export interface PassingService {
  serviceId: string;
  slug: string;
  name: string;
  fitId: string;
  fitScore: number;
  adjustedScore: number;
}

/** Each company's passing services, best adjusted score first, with its facts; no passing service for a lead that is not a prospect. */
export async function passingWithFacts(
  db: DbOrTx,
  companyIds: string[],
  now: Date,
): Promise<Map<string, { passing: PassingService[]; facts: CompanyFacts }>> {
  const out = new Map<string, { passing: PassingService[]; facts: CompanyFacts }>();
  if (companyIds.length === 0) return out;
  const [weights, catalog, list, prospects] = await Promise.all([
    getRankingWeights(db),
    db.select().from(services),
    loadCompanies(db, companyIds),
    db
      .select({ companyId: leads.companyId })
      .from(leads)
      .where(and(inArray(leads.companyId, companyIds), isProspect)),
  ]);
  const prospectIds = new Set(prospects.map((p) => p.companyId));
  const serviceOf = new Map(catalog.map((s) => [s.id, s]));
  for (const data of list) {
    const passing: PassingService[] = [];
    if (prospectIds.has(data.id)) {
      for (const state of assess(data, catalog, weights, now).fitStates) {
        const service = serviceOf.get(state.serviceId);
        const fit = data.fits.find((f) => f.serviceId === state.serviceId);
        if (!service?.active || !fit || !state.ranks) continue;
        if (state.adjustedScore < weights.qualifyCutoff) continue;
        passing.push({
          serviceId: service.id,
          slug: service.slug,
          name: service.name,
          fitId: fit.id,
          fitScore: fit.score,
          adjustedScore: state.adjustedScore,
        });
      }
      passing.sort((a, b) => b.adjustedScore - a.adjustedScore || a.slug.localeCompare(b.slug));
    }
    out.set(data.id, { passing, facts: data.facts });
  }
  return out;
}

/** Each company's passing services, best adjusted score first; empty for a lead that is not a prospect. */
export async function passingServices(
  db: DbOrTx,
  companyIds: string[],
  now: Date,
): Promise<Map<string, PassingService[]>> {
  const found = await passingWithFacts(db, companyIds, now);
  return new Map([...found].map(([id, { passing }]) => [id, passing]));
}
