import {
  type CitationView,
  type CompanyFacts,
  companyFacts,
  type Factor,
  type FitView,
  type LeadDetail,
  type LeadList,
  type LeadRow,
  type LeadStatus,
  type ManualStatus,
  type Region,
  type RuleMatchView,
  type Signal,
  SignalSchema,
  type StatusReason,
} from "@willy/shared";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { companyDetail, signalFromRow } from "../companies/detail";
import type { Db } from "../db/client";
import {
  type CitationSnapshot,
  companies,
  companySources,
  type FitSentence,
  fits,
  jobs,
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
import {
  citedSignalKeys,
  type FitRow,
  type FitState,
  fitState,
  isPageKey,
  leadStatus,
  type RuleResult,
  rankLead,
} from "./rank";

type ServiceRow = typeof services.$inferSelect;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

interface CompanyData {
  id: string;
  name: string;
  domain: string;
  manual: { status: ManualStatus; reason: string | null; at: Date } | null;
  results: RuleResult[];
  fits: FitRow[];
  flagged: Set<string>;
  firstSeen: Map<string, Date>;
  facts: CompanyFacts;
  sources: { name: string; weight: number }[];
  labels: Map<string, string>;
}

interface Assessment {
  status: LeadStatus;
  reason: StatusReason;
  score: number | null;
  breakdown: Factor[];
  fitStates: FitState[];
  topFit: FitRow | undefined;
  ruleScore: number;
  newestFitAt: number;
}

export interface FeedbackContext {
  status: LeadStatus;
  statusReason: StatusReason;
  score: number | null;
  breakdown: Factor[];
  topService: string | null;
  fits: {
    serviceSlug: string;
    fitId: string;
    score: number;
    adjustedScore: number;
    ruleScore: number;
    model: string;
    promptVersion: string;
    rationale: FitSentence[];
    citations: CitationSnapshot[];
  }[];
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
async function loadCompanies(db: DbOrTx, ids?: string[]): Promise<CompanyData[]> {
  if (ids?.length === 0) return [];
  const scoped = (column: PgColumn) => (ids ? inArray(column, ids) : undefined);
  const [rows, results, currentFits, flags, firstSeen, links] = await Promise.all([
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
  ]);
  const resultsBy = group(results, (r) => r.companyId);
  const fitsBy = group(currentFits, (f) => f.companyId);
  const flagsBy = group(flags, (f) => f.companyId);
  const seenBy = group(firstSeen, (f) => f.companyId);
  const linksBy = group(links, (l) => l.companyId);
  return rows.map(({ company, lead }) => ({
    id: company.id,
    name: company.name,
    domain: company.domain,
    manual:
      lead?.manualStatus && lead.manualStatusAt
        ? { status: lead.manualStatus, reason: lead.manualReason, at: lead.manualStatusAt }
        : null,
    results: resultsBy.get(company.id) ?? [],
    fits: fitsBy.get(company.id) ?? [],
    flagged: new Set((flagsBy.get(company.id) ?? []).map((f) => f.signalKey)),
    firstSeen: new Map((seenBy.get(company.id) ?? []).map((s) => [s.key, s.firstSeenAt])),
    facts: companyFacts(linksBy.get(company.id) ?? []),
    sources: (linksBy.get(company.id) ?? []).map((l) => ({ name: l.name, weight: l.weight })),
    labels: new Map(),
  }));
}

function snapshotOf(fit: FitRow, key: string): CitationSnapshot | undefined {
  return fit.citations.find((c) => c.key === key);
}

/** When a cited or matched key was first seen: the first-seen table, else the fit snapshot's observation. */
function firstSeenOf(data: CompanyData, fit: FitRow | undefined, key: string): Date | undefined {
  const seen = data.firstSeen.get(key);
  if (seen) return seen;
  const snap = fit ? snapshotOf(fit, key) : undefined;
  return snap?.source === "signal" ? new Date(snap.observedAt) : undefined;
}

/** Fills each company's signal labels, which only the breakdown of a shown lead needs. */
async function attachLabels(db: DbOrTx, list: CompanyData[]): Promise<void> {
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
  if (s.type === "job_post") return `${type} '${String(value.title)}'`;
  const name = Object.values(value).find((v) => typeof v === "string");
  return name ? `${type} ${name}` : type;
}

/** The newest first-seen among the best fit's cited and matched signals that are not flagged, with the signal's name. */
function newestEvidence(data: CompanyData, serviceId: string): { at: Date; label: string } | null {
  const fit = data.fits.find((f) => f.serviceId === serviceId);
  const result = data.results.find((r) => r.serviceId === serviceId);
  const keys = [
    ...(fit ? citedSignalKeys(fit) : []),
    ...(result?.matches.flatMap((m) => m.signalKeys) ?? []),
  ].filter((k) => !data.flagged.has(k));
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

function assess(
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
            data.flagged,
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
  const { status, reason } = leadStatus(
    data.manual?.status ?? null,
    results,
    fitStates,
    weights.qualifyCutoff,
  );
  const topFit = currentFits.find((f) => f.serviceId === ranked.topServiceId);
  const topState = fitStates.find((f) => f.serviceId === ranked.topServiceId);
  return {
    status,
    reason,
    score: ranked.score,
    breakdown: ranked.breakdown,
    fitStates,
    topFit,
    ruleScore: topState?.ruleScore ?? Math.max(0, ...results.map((r) => r.score)),
    newestFitAt: Math.max(0, ...currentFits.map((f) => f.createdAt.getTime())),
  };
}

/** The first cited rationale sentence, else the first sentence marked uncited. */
function headline(rationale: FitSentence[]): LeadRow["rationale"] {
  const cited = rationale.find((s) => s.citationKeys.length > 0);
  if (cited) return { text: cited.text, uncited: false };
  const first = rationale[0];
  return first ? { text: first.text, uncited: true } : null;
}

function toRow(data: CompanyData, a: Assessment, serviceOf: Map<string, ServiceRow>): LeadRow {
  const top = a.topFit ? serviceOf.get(a.topFit.serviceId) : undefined;
  return {
    companyId: data.id,
    name: data.name,
    domain: data.domain,
    status: a.status,
    statusReason: a.reason,
    score: a.score,
    topService: top ? { slug: top.slug, name: top.name } : null,
    breakdown: a.breakdown,
    rationale: a.topFit ? headline(a.topFit.rationale) : null,
    region: data.facts.region ?? null,
    fitAt: a.topFit?.createdAt.toISOString() ?? null,
  };
}

export interface LeadQuery {
  service?: string;
  region?: Region;
  status?: LeadStatus[];
  reason?: Exclude<StatusReason, null>;
  cursor?: string;
  limit?: number;
}

/** The queue: leads ordered by score and filtered by status, region and service; under a service filter status, score and top service come from that service alone, and `counts` of automatic not-a-fit leads by reason stay global. */
export async function listLeads(db: DbOrTx, q: LeadQuery, now: Date): Promise<LeadList> {
  const [weights, catalog, all] = await Promise.all([
    getRankingWeights(db),
    db.select().from(services),
    loadCompanies(db),
  ]);
  const serviceOf = new Map(catalog.map((s) => [s.id, s]));
  const onlyService = q.service ? catalog.find((s) => s.slug === q.service)?.id : undefined;
  const statuses = q.status ?? (q.reason ? ["not_a_fit"] : ["qualified", "new"]);

  const counts = { below_cutoff: 0, llm_disqualified: 0, no_service_passes: 0 };
  const entries: { data: CompanyData; a: Assessment }[] = [];
  for (const data of all) {
    const overall = assess(data, catalog, weights, now);
    if (overall.status === "not_a_fit" && overall.reason && overall.reason !== "manual") {
      counts[overall.reason] += 1;
    }
    if (q.service && !(onlyService && data.results.some((r) => r.serviceId === onlyService))) {
      continue;
    }
    if (q.region && data.facts.region !== q.region) continue;
    const a = q.service ? assess(data, catalog, weights, now, onlyService) : overall;
    if (!statuses.includes(a.status)) continue;
    if (q.reason && a.reason !== q.reason) continue;
    entries.push({ data, a });
  }
  entries.sort(
    (x, y) =>
      Number(x.a.score === null) - Number(y.a.score === null) ||
      (y.a.score ?? 0) - (x.a.score ?? 0) ||
      y.a.ruleScore - x.a.ruleScore ||
      y.a.newestFitAt - x.a.newestFitAt ||
      x.data.id.localeCompare(y.data.id),
  );
  const limit = Math.min(q.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const offset = Math.max(0, Number.parseInt(q.cursor ?? "0", 10) || 0);
  const page = entries.slice(offset, offset + limit);
  await attachLabels(
    db,
    page.map((e) => e.data),
  );
  return {
    items: page.map(({ data }) =>
      toRow(data, assess(data, catalog, weights, now, onlyService), serviceOf),
    ),
    nextCursor: offset + limit < entries.length ? String(offset + limit) : null,
    counts,
  };
}

function snapshotSignal(snap: Extract<CitationSnapshot, { source: "signal" }>): Signal {
  return SignalSchema.parse({
    type: snap.type,
    step: snap.step,
    url: snap.url,
    observedAt: snap.observedAt,
    strength: snap.strength,
    evidence: snap.evidence,
    value: snap.value,
  });
}

interface DetailContext {
  data: CompanyData;
  current: Map<string, { signal: Signal; observedAt: Date }>;
}

function citationView(key: string, fit: FitRow, ctx: DetailContext): CitationView | undefined {
  const snap = snapshotOf(fit, key);
  if (isPageKey(key)) {
    return snap?.source === "page"
      ? {
          source: "page",
          url: snap.url,
          kind: snap.kind,
          excerpt: snap.excerpt,
          fetchedAt: snap.fetchedAt,
        }
      : undefined;
  }
  const current = ctx.current.get(key);
  const flagged = ctx.data.flagged.has(key);
  if (current) {
    const firstSeen = ctx.data.firstSeen.get(key) ?? current.observedAt;
    return {
      source: "signal",
      key,
      signal: current.signal,
      firstSeenAt: firstSeen.toISOString(),
      seen: "current",
      flagged,
    };
  }
  if (snap?.source !== "signal") return undefined;
  return {
    source: "signal",
    key,
    signal: snapshotSignal(snap),
    firstSeenAt: (ctx.data.firstSeen.get(key) ?? new Date(snap.observedAt)).toISOString(),
    seen: "no_longer_seen",
    flagged,
  };
}

function fitView(
  fit: FitRow,
  service: ServiceRow,
  state: FitState,
  history: number,
  ctx: DetailContext,
): FitView {
  const citations = (keys: string[]) => keys.flatMap((k) => citationView(k, fit, ctx) ?? []);
  return {
    serviceSlug: service.slug,
    serviceName: service.name,
    score: fit.score,
    adjustedScore: state.adjustedScore,
    citationsHeld: state.citationsHeld,
    citationsTotal: state.citationsTotal,
    rationale: fit.rationale.map((s) => ({
      text: s.text,
      citations: citations(s.citationKeys),
      uncited: s.citationKeys.length === 0,
    })),
    disqualifiers: fit.disqualifiers.map((d) => ({
      text: d.text,
      citations: citations(d.citationKeys),
      counts: d.citationKeys.some((k) => !isPageKey(k)),
    })),
    rulesPass: state.rulesPass,
    ranks: state.ranks,
    model: fit.model,
    promptVersion: fit.promptVersion,
    createdAt: fit.createdAt.toISOString(),
    history,
  };
}

function matchViews(result: RuleResult, ctx: DetailContext): RuleMatchView[] {
  return result.matches.map((m) => ({
    ruleId: m.ruleId,
    label: m.label,
    points: m.points,
    disqualify: m.disqualify,
    signals: m.signalKeys.flatMap((key) => {
      const current = ctx.current.get(key);
      return current ? [{ key, signal: current.signal, flagged: ctx.data.flagged.has(key) }] : [];
    }),
    checked: m.checked,
  }));
}

/** One lead with its ranking, fits and citations, rule evaluations and flag counts, or null when the company does not exist. */
export async function getLead(db: Db, companyId: string, now: Date): Promise<LeadDetail | null> {
  const company = await companyDetail(db, companyId);
  if (!company) return null;
  const [weights, catalog, [data], signalRows, history, flagRows, fitJobs] = await Promise.all([
    getRankingWeights(db),
    db.select().from(services),
    loadCompanies(db, [companyId]),
    db
      .selectDistinctOn([signals.key])
      .from(signals)
      .where(and(eq(signals.companyId, companyId), isNotNull(signals.key)))
      .orderBy(signals.key, desc(signals.observedAt)),
    db
      .select({ serviceId: fits.serviceId, n: sql<number>`count(*)::int` })
      .from(fits)
      .where(and(eq(fits.companyId, companyId), isNotNull(fits.supersededAt)))
      .groupBy(fits.serviceId),
    db
      .select({ type: signalFlags.signalType, n: sql<number>`count(*)::int` })
      .from(signalFlags)
      .where(eq(signalFlags.companyId, companyId))
      .groupBy(signalFlags.signalType),
    db
      .select({ payload: jobs.payload })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, "qualify_fit"),
          inArray(jobs.status, ["queued", "leased"]),
          sql`${jobs.payload}->>'companyId' = ${companyId}`,
        ),
      ),
  ]);
  if (!data) return null;
  await attachLabels(db, [data]);
  const serviceOf = new Map(catalog.map((s) => [s.id, s]));
  const a = assess(data, catalog, weights, now);
  const ctx: DetailContext = {
    data,
    current: new Map(
      signalRows.map((r) => [
        r.key as string,
        { signal: signalFromRow(r), observedAt: r.observedAt },
      ]),
    ),
  };
  const historyOf = new Map(history.map((h) => [h.serviceId, h.n]));
  const bySlug = <T extends { slug: string }>(x: T, y: T) => x.slug.localeCompare(y.slug);
  const fitViews = data.fits.flatMap((fit) => {
    const service = serviceOf.get(fit.serviceId);
    const state = a.fitStates.find((s) => s.serviceId === fit.serviceId);
    return service && state
      ? [
          {
            slug: service.slug,
            view: fitView(fit, service, state, historyOf.get(fit.serviceId) ?? 0, ctx),
          },
        ]
      : [];
  });
  const evaluations = data.results.flatMap((result) => {
    const service = serviceOf.get(result.serviceId);
    return service
      ? [
          {
            slug: service.slug,
            view: {
              serviceSlug: service.slug,
              serviceName: service.name,
              score: result.score,
              threshold: service.llmThreshold,
              passed: result.passed,
              disqualified: result.disqualified,
              matches: matchViews(result, ctx),
            },
          },
        ]
      : [];
  });
  const jobSlugs = fitJobs.flatMap((j) => {
    const service = serviceOf.get((j.payload as { serviceId: string }).serviceId);
    return service ? [service.slug] : [];
  });
  return {
    company,
    status: a.status,
    statusReason: a.reason,
    manual: data.manual
      ? { status: data.manual.status, reason: data.manual.reason, at: data.manual.at.toISOString() }
      : null,
    score: a.score,
    breakdown: a.breakdown,
    fits: fitViews.sort(bySlug).map((f) => f.view),
    evaluations: evaluations.sort(bySlug).map((e) => e.view),
    flagCounts: Object.fromEntries(flagRows.map((f) => [f.type, f.n])),
    activeFitJobs: [...new Set(jobSlugs)].sort(),
  };
}

/** The status, score, breakdown and current fits with their rationale and citations that a feedback event records. */
export async function leadContext(
  db: DbOrTx,
  companyId: string,
  now: Date,
): Promise<FeedbackContext> {
  const [weights, catalog, [data]] = await Promise.all([
    getRankingWeights(db),
    db.select().from(services),
    loadCompanies(db, [companyId]),
  ]);
  if (!data) {
    return {
      status: "new",
      statusReason: null,
      score: null,
      breakdown: [],
      topService: null,
      fits: [],
    };
  }
  await attachLabels(db, [data]);
  const slugOf = new Map(catalog.map((s) => [s.id, s.slug]));
  const a = assess(data, catalog, weights, now);
  return {
    status: a.status,
    statusReason: a.reason,
    score: a.score,
    breakdown: a.breakdown,
    topService: a.topFit ? (slugOf.get(a.topFit.serviceId) ?? null) : null,
    fits: data.fits.flatMap((fit) => {
      const state = a.fitStates.find((s) => s.serviceId === fit.serviceId);
      const serviceSlug = slugOf.get(fit.serviceId);
      return state && serviceSlug
        ? [
            {
              serviceSlug,
              fitId: fit.id,
              score: fit.score,
              adjustedScore: state.adjustedScore,
              ruleScore: state.ruleScore,
              model: fit.model,
              promptVersion: fit.promptVersion,
              rationale: fit.rationale,
              citations: fit.citations,
            },
          ]
        : [];
    }),
  };
}
