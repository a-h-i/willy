import type {
  CompanyFacts,
  Factor,
  LeadDetail,
  LeadFit,
  LeadStatus,
  RuleMatchView,
  RuleMissView,
  ServiceEvaluationView,
  Signal,
  StatusReason,
} from "@willy/shared";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { companyDetail, signalFromRow } from "../companies/detail";
import { anyId } from "../db/any-id";
import {
  type CitationSnapshot,
  type FitSentence,
  fits,
  jobs,
  leads,
  leadTransitionServices,
  leadTransitions,
  reevaluations,
  services,
  signalFlags,
  signals,
} from "../db/schema";
import { groupBy } from "../group-by";
import { leadIndustries } from "../industry/read";
import type { DbOrTx } from "../jobs/queue";
import { leadResearch } from "../research/view";
import { getLeadSettings, getRankingWeights } from "../settings/repo";
import { type Assessment, assess, attachLabels, type CompanyData, loadCompanies } from "./assess";
import { contactedFits, snapshotView } from "./fit-history";
import { lifecycleSegments } from "./history";
import { probablyColdSql } from "./lists";
import { isProspect } from "./prospect";
import type { RuleResult } from "./rank";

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

type ServiceRow = typeof services.$inferSelect;

interface DetailContext {
  data: CompanyData;
  current: Map<string, { signal: Signal; observedAt: Date }>;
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
    rank: m.rank,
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

/** A lead's facts, current fits and rule evaluations as the Lead page shows them, with its flagged signal keys; `contactedAt` is left empty. */
export interface LeadEvaluation {
  facts: CompanyFacts;
  fits: LeadFit[];
  evaluations: ServiceEvaluationView[];
  flagged: Set<string>;
}

interface Evaluated {
  data: CompanyData;
  assessment: Assessment;
  evaluation: LeadEvaluation;
}

const bySlug = (x: { serviceSlug: string }, y: { serviceSlug: string }) =>
  x.serviceSlug.localeCompare(y.serviceSlug);

function evaluationOf(
  data: CompanyData,
  a: Assessment,
  serviceOf: Map<string, ServiceRow>,
  ctx: DetailContext,
  totalOf: Map<string, number>,
): LeadEvaluation {
  const fitViews = data.fits.flatMap((fit): LeadFit[] => {
    const service = serviceOf.get(fit.serviceId);
    const state = a.fitStates.find((s) => s.serviceId === fit.serviceId);
    return service && state
      ? [
          {
            serviceSlug: service.slug,
            serviceName: service.name,
            total: totalOf.get(fit.serviceId) ?? 1,
            rulesPass: state.rulesPass,
            ranks: state.ranks,
            latest: { ...snapshotView(fit), contactedAt: [] },
          },
        ]
      : [];
  });
  const evaluations = data.results.flatMap((result): ServiceEvaluationView[] => {
    const service = serviceOf.get(result.serviceId);
    return service
      ? [
          {
            serviceSlug: service.slug,
            serviceName: service.name,
            score: result.score,
            threshold: service.llmThreshold,
            passed: result.passed,
            disqualified: result.disqualified,
            matches: matchViews(result, ctx),
            misses: missViews(result, ctx),
          },
        ]
      : [];
  });
  return {
    facts: data.facts,
    fits: fitViews.sort(bySlug),
    evaluations: evaluations.sort(bySlug),
    flagged: data.flagged,
  };
}

/** The leads' stored data, assessment and Lead page evaluation, with the weights and catalog they were read with, in a fixed number of statements. */
async function evaluate(db: DbOrTx, ids: string[], now: Date) {
  const [weights, catalog, list, signalRows, totals] = await Promise.all([
    getRankingWeights(db),
    db.select().from(services),
    loadCompanies(db, ids),
    db
      .selectDistinctOn([signals.companyId, signals.key])
      .from(signals)
      .where(and(anyId(signals.companyId, ids), isNotNull(signals.key)))
      .orderBy(signals.companyId, signals.key, desc(signals.observedAt)),
    db
      .select({
        companyId: fits.companyId,
        serviceId: fits.serviceId,
        n: sql<number>`count(*)::int`,
      })
      .from(fits)
      .where(anyId(fits.companyId, ids))
      .groupBy(fits.companyId, fits.serviceId),
  ]);
  await attachLabels(db, list);
  const serviceOf = new Map(catalog.map((s) => [s.id, s]));
  const signalsBy = groupBy(signalRows, (r) => r.companyId);
  const totalsBy = groupBy(totals, (t) => t.companyId);
  const byId = new Map<string, Evaluated>();
  for (const data of list) {
    const assessment = assess(data, catalog, weights, now);
    const ctx: DetailContext = {
      data,
      current: new Map(
        (signalsBy.get(data.id) ?? []).map((r) => [
          r.key as string,
          { signal: signalFromRow(r), observedAt: r.observedAt },
        ]),
      ),
    };
    const totalOf = new Map((totalsBy.get(data.id) ?? []).map((t) => [t.serviceId, t.n]));
    byId.set(data.id, {
      data,
      assessment,
      evaluation: evaluationOf(data, assessment, serviceOf, ctx, totalOf),
    });
  }
  return { weights, serviceOf, byId };
}

/** Each lead's facts, current fits and rule evaluations as the Lead page shows them, in a fixed number of statements; unknown ids are absent. */
export async function leadEvaluations(
  db: DbOrTx,
  ids: string[],
  now: Date,
): Promise<Map<string, LeadEvaluation>> {
  if (ids.length === 0) return new Map();
  const { byId } = await evaluate(db, ids, now);
  return new Map([...byId].map(([id, { evaluation }]) => [id, evaluation]));
}

/** One lead with its ranking, fits and citations, rule evaluations and flag counts, or null when the company does not exist. */
export async function getLead(
  db: DbOrTx,
  companyId: string,
  now: Date,
): Promise<LeadDetail | null> {
  const company = await companyDetail(db, companyId);
  if (!company) return null;
  const settings = getLeadSettings(db);
  const [
    { weights, serviceOf, byId },
    flagRows,
    fitJobs,
    leadSettings,
    lifecycle,
    pitched,
    contacted,
    [cold],
    [pending],
    industries,
    research,
  ] = await Promise.all([
    evaluate(db, [companyId], now),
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
    contactedFits(db, companyId),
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
    db
      .select({
        pending: sql<boolean>`${reevaluations.done} < ${reevaluations.requested}`,
        retryAt: reevaluations.retryAt,
      })
      .from(reevaluations)
      .where(eq(reevaluations.companyId, companyId)),
    leadIndustries(db, companyId),
    leadResearch(db, companyId),
  ]);
  const found = byId.get(companyId);
  if (!found) return null;
  const { data, assessment: a, evaluation } = found;
  const { status, reason } = statusOf(data);
  const topService = serviceOf.get(cold?.topServiceId ?? "");
  const topFit = data.fits.find((f) => f.serviceId === topService?.id);
  const jobSlugs = fitJobs.flatMap((j) => {
    const service = serviceOf.get((j.payload as { serviceId: string }).serviceId);
    return service ? [service.slug] : [];
  });
  return {
    company,
    facts: evaluation.facts,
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
    industries,
    fits: evaluation.fits.map((f) => ({
      ...f,
      latest: {
        ...f.latest,
        contactedAt: (contacted.get(f.latest.id) ?? []).map((d) => d.toISOString()),
      },
    })),
    research,
    evaluations: evaluation.evaluations,
    flagCounts: Object.fromEntries(flagRows.map((f) => [f.type, f.n])),
    activeFitJobs: [...new Set(jobSlugs)].sort(),
    evaluationPending: pending?.pending ?? false,
    evaluationRetryAt:
      pending?.pending && pending.retryAt && pending.retryAt > now
        ? pending.retryAt.toISOString()
        : null,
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
