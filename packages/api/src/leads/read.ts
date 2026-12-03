import {
  type CitationView,
  type Factor,
  type FitView,
  type LeadDetail,
  type LeadStatus,
  type RuleMatchView,
  type RuleMissView,
  type Signal,
  SignalSchema,
  type StatusReason,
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
import { assess, attachLabels, type CompanyData, loadCompanies, snapshotOf } from "./assess";
import { lifecycleSegments } from "./history";
import { probablyColdSql } from "./lists";
import { isProspect } from "./prospect";
import { type FitRow, type FitState, isPageKey, type RuleResult } from "./rank";

type ServiceRow = typeof services.$inferSelect;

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

/** The lead's stored status and reason. */
function statusOf(data: CompanyData): { status: LeadStatus; reason: StatusReason } {
  return { status: data.stored.status, reason: data.stored.reason };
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
    ratings: fit.ratings?.map(({ target, evidence }) => ({ target, evidence })) ?? null,
    rulesPass: state.rulesPass,
    ranks: state.ranks,
    model: fit.model,
    promptVersion: fit.promptVersion,
    createdAt: fit.createdAt.toISOString(),
    history,
  };
}

function ruleSignalViews(keys: string[], ctx: DetailContext) {
  return keys.flatMap((key) => {
    const current = ctx.current.get(key);
    if (!current) return [];
    const firstSeen = ctx.data.firstSeen.get(key) ?? current.observedAt;
    return [
      {
        key,
        signal: current.signal,
        firstSeenAt: firstSeen.toISOString(),
        flagged: ctx.data.flagged.has(key),
      },
    ];
  });
}

function matchViews(result: RuleResult, ctx: DetailContext): RuleMatchView[] {
  return result.matches.map((m) => ({
    ruleId: m.ruleId,
    label: m.label,
    points: m.points,
    disqualify: m.disqualify,
    signals: ruleSignalViews(m.signalKeys, ctx),
    checked: m.checked,
  }));
}

function missViews(result: RuleResult, ctx: DetailContext): RuleMissView[] {
  return result.misses.map(({ reason, ...rule }) => {
    if (reason.kind === "short")
      return {
        ...rule,
        reason: {
          kind: "short",
          needed: reason.needed,
          found: reason.signalKeys.length,
          signals: ruleSignalViews(reason.signalKeys, ctx),
        },
      };
    if (reason.kind === "present")
      return {
        ...rule,
        reason: { kind: "present", signals: ruleSignalViews(reason.signalKeys, ctx) },
      };
    return { ...rule, reason };
  });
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
        .select({
          probablyCold: probablyColdSql(probablyColdDays, now),
          prospect: sql<boolean>`${isProspect}`,
          topServiceId: leads.topServiceId,
        })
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
              misses: missViews(result, ctx),
            },
          },
        ]
      : [];
  });
  const topService = serviceOf.get(cold?.topServiceId ?? "");
  const topFit = data.fits.find((f) => f.serviceId === topService?.id);
  const jobSlugs = fitJobs.flatMap((j) => {
    const service = serviceOf.get((j.payload as { serviceId: string }).serviceId);
    return service ? [service.slug] : [];
  });
  return {
    company,
    facts: data.facts,
    status,
    statusReason: reason,
    statusAt: data.stored.at.toISOString(),
    prospect: cold?.prospect ?? false,
    userActed: data.stored.userActedAt !== null,
    probablyCold: cold?.probablyCold ?? false,
    probablyColdDays: leadSettings.probablyColdDays,
    lifecycle,
    pitched,
    score: a.score,
    topService:
      topService && topFit
        ? { slug: topService.slug, name: topService.name, fitScore: topFit.score }
        : null,
    breakdown: a.breakdown,
    qualifyCutoff: weights.qualifyCutoff,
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
