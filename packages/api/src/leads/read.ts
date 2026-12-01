import {
  type CitationView,
  type Factor,
  type FitView,
  type LeadDetail,
  type LeadList,
  type LeadRow,
  type LeadStatus,
  type Region,
  type RuleMatchView,
  type Signal,
  SignalSchema,
  type StatusReason,
  type Verdict,
} from "@willy/shared";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { companyDetail, signalFromRow } from "../companies/detail";
import type { Db } from "../db/client";
import {
  type CitationSnapshot,
  type FitSentence,
  fits,
  jobs,
  leads,
  leadTransitionServices,
  leadTransitions,
  services,
  signalFlags,
  signals,
} from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { getLeadSettings, getRankingWeights } from "../settings/repo";
import {
  type Assessment,
  assess,
  attachLabels,
  type CompanyData,
  headline,
  loadCompanies,
  snapshotOf,
} from "./assess";
import { lifecycleSegments } from "./history";
import { probablyColdSql } from "./lists";
import { type FitRow, type FitState, isPageKey, type RuleResult } from "./rank";

type ServiceRow = typeof services.$inferSelect;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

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

/** The lead's stored status, or one service's verdict while no user has acted on the lead. */
function statusOf(
  data: CompanyData,
  serviceAssessment?: Assessment,
): { status: LeadStatus; reason: StatusReason } {
  if (serviceAssessment && !data.stored.userActedAt) return serviceAssessment.verdict;
  return { status: data.stored.status, reason: data.stored.reason };
}

function toRow(
  data: CompanyData,
  a: Assessment,
  { status, reason }: ReturnType<typeof statusOf>,
  serviceOf: Map<string, ServiceRow>,
): LeadRow {
  const top = a.topFit ? serviceOf.get(a.topFit.serviceId) : undefined;
  return {
    companyId: data.id,
    name: data.name,
    domain: data.domain,
    status,
    statusReason: reason,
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
  reason?: Verdict;
  cursor?: string;
  limit?: number;
}

/** The queue: leads ordered by score and filtered by status, verdict, region and service; under a service filter the score, the top service and, while no user has acted, the status come from that service alone; `counts` of new leads by verdict stay global. */
export async function listLeads(db: DbOrTx, q: LeadQuery, now: Date): Promise<LeadList> {
  const [weights, catalog, all] = await Promise.all([
    getRankingWeights(db),
    db.select().from(services),
    loadCompanies(db),
  ]);
  const serviceOf = new Map(catalog.map((s) => [s.id, s]));
  const onlyService = q.service ? catalog.find((s) => s.slug === q.service)?.id : undefined;
  const statuses: LeadStatus[] = q.status ?? (q.reason ? ["new"] : ["ready", "new"]);

  const counts = { below_cutoff: 0, llm_disqualified: 0, no_service_passes: 0 };
  const entries: { data: CompanyData; a: Assessment; status: ReturnType<typeof statusOf> }[] = [];
  for (const data of all) {
    const overall = statusOf(data);
    if (overall.status === "new" && overall.reason) counts[overall.reason] += 1;
    if (q.service && !(onlyService && data.results.some((r) => r.serviceId === onlyService))) {
      continue;
    }
    if (q.region && data.facts.region !== q.region) continue;
    const a = assess(data, catalog, weights, now, onlyService);
    const status = onlyService ? statusOf(data, a) : overall;
    if (!statuses.includes(status.status)) continue;
    if (q.reason && status.reason !== q.reason) continue;
    entries.push({ data, a, status });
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
    items: page.map(({ data, status }) =>
      toRow(data, assess(data, catalog, weights, now, onlyService), status, serviceOf),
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
  const settings = getLeadSettings(db);
  const [
    weights,
    catalog,
    [data],
    signalRows,
    history,
    flagRows,
    fitJobs,
    leadSettings,
    lifecycle,
    pitched,
    [cold],
  ] = await Promise.all([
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
    settings,
    lifecycleSegments(db, companyId, now),
    db
      .select({ slug: services.slug, name: leadTransitionServices.serviceName })
      .from(leadTransitionServices)
      .leftJoin(services, eq(services.id, leadTransitionServices.serviceId))
      .where(
        eq(
          leadTransitionServices.transitionId,
          db
            .select({ id: leadTransitions.id })
            .from(leadTransitions)
            .where(
              and(
                eq(leadTransitions.companyId, companyId),
                eq(leadTransitions.toStatus, "contacted"),
              ),
            )
            .orderBy(desc(leadTransitions.at), desc(leadTransitions.id))
            .limit(1),
        ),
      )
      .orderBy(leadTransitionServices.serviceName),
    settings.then(({ probablyColdDays }) =>
      db
        .select({ probablyCold: probablyColdSql(probablyColdDays, now) })
        .from(leads)
        .where(eq(leads.companyId, companyId)),
    ),
  ]);
  if (!data) return null;
  await attachLabels(db, [data]);
  const serviceOf = new Map(catalog.map((s) => [s.id, s]));
  const a = assess(data, catalog, weights, now);
  const { status, reason } = statusOf(data);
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
    status,
    statusReason: reason,
    statusAt: data.stored.at.toISOString(),
    userActed: data.stored.userActedAt !== null,
    probablyCold: cold?.probablyCold ?? false,
    probablyColdDays: leadSettings.probablyColdDays,
    lifecycle,
    pitched,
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
  const { status, reason } = statusOf(data);
  return {
    status,
    statusReason: reason,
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
