import {
  type CompanyFacts,
  type Factor,
  isWebKey,
  type RankingWeights,
  type RatingLevel,
  type RuleMatch,
  ratingCounts,
  teamSizeBand,
  type Verdict,
} from "@willy/shared";
import type { fits, ruleResults } from "../db/schema";

export type RuleResult = typeof ruleResults.$inferSelect;
export type FitRow = typeof fits.$inferSelect;

export const DAY_MS = 86_400_000;

export interface FitState {
  serviceId: string;
  score: number;
  ruleScore: number;
  adjustedScore: number;
  citationsHeld: number;
  citationsTotal: number;
  rulesPass: boolean;
  llmDisqualified: boolean;
  ranks: boolean;
  createdAt: Date;
  ratings: RatingLevel[] | null;
}

export const isPageKey = (key: string) => key.startsWith("page:");

/** The distinct signal, page and web keys a fit's rationale and ratings cite. */
export function citedKeys(fit: FitRow): { signals: string[]; pages: string[]; web: string[] } {
  const keys = [
    ...new Set([...fit.rationale, ...(fit.ratings ?? [])].flatMap((s) => s.citationKeys)),
  ];
  return {
    signals: keys.filter((k) => !isPageKey(k) && !isWebKey(k)),
    pages: keys.filter(isPageKey),
    web: keys.filter(isWebKey),
  };
}

/** The distinct signal keys a fit's rationale and ratings cite. */
export function citedSignalKeys(fit: FitRow): string[] {
  return citedKeys(fit).signals;
}

/** The keys a fit's snapshot lists as flagged. */
export const flaggedOf = (fit: FitRow): Set<string> =>
  new Set(Array.isArray(fit.snapshot?.flagged) ? fit.snapshot.flagged : []);

/** The share of a fit's citations that hold against a flagged set; a flagged key that is not cited changes nothing. */
export function citationState(
  fit: FitRow,
  flagged: Set<string>,
): { adjustedScore: number; citationsHeld: number; citationsTotal: number } {
  const { signals, pages, web } = citedKeys(fit);
  const total = signals.length + pages.length + web.length;
  const held = signals.filter((k) => !flagged.has(k)).length + pages.length + web.length;
  return {
    adjustedScore: total === 0 ? fit.score : (fit.score * held) / total,
    citationsHeld: held,
    citationsTotal: total,
  };
}

/** A fit with its score scaled by the share of its citations that hold (pages and web sources always hold), and whether it ranks. */
export function fitState(
  fit: FitRow,
  result: RuleResult | undefined,
  service: { active: boolean; priorityWeight: number },
  flagged: Set<string>,
): FitState {
  const llmDisqualified = fit.disqualifiers.some((d) => d.citationKeys.some((k) => !isPageKey(k)));
  const rulesPass = result?.passed ?? false;
  return {
    serviceId: fit.serviceId,
    score: fit.score,
    ruleScore: result?.score ?? fit.ruleScore,
    ...citationState(fit, flagged),
    rulesPass,
    llmDisqualified,
    ranks: service.active && rulesPass && !llmDisqualified,
    createdAt: fit.createdAt,
    ratings: fit.ratings?.map((r) => r.evidence) ?? null,
  };
}

/** 1 for evidence first seen within 30 days, falling to 0.5 at 180 days; 0.5 without dated evidence. */
export function freshness(newest: Date | null, now: Date): number {
  if (!newest) return 0.5;
  const days = (now.getTime() - newest.getTime()) / DAY_MS;
  return days <= 30 ? 1 : days >= 180 ? 0.5 : 1 - (0.5 * (days - 30)) / 150;
}

interface RankInput {
  fits: FitState[];
  services: { id: string; slug: string; priorityWeight: number }[];
  sources: { name: string; weight: number }[];
  facts: CompanyFacts;
  newestEvidence: (serviceId: string) => { at: Date; label: string } | null;
  matches: (serviceId: string) => RuleMatch[];
  weights: RankingWeights;
  now: Date;
}

/** The lead's score from its best ranking fit and the weighting factors, with each factor listed; null when no fit ranks. */
export function rankLead(input: RankInput): {
  score: number | null;
  topServiceId: string | null;
  breakdown: Factor[];
} {
  const slugOf = new Map(input.services.map((s) => [s.id, s.slug]));
  const priorityOf = new Map(input.services.map((s) => [s.id, s.priorityWeight]));
  const weighted = (f: FitState) => f.adjustedScore * (priorityOf.get(f.serviceId) ?? 1);
  const [best] = input.fits
    .filter((f) => f.ranks)
    .sort(
      (a, b) =>
        weighted(b) - weighted(a) ||
        b.ruleScore - a.ruleScore ||
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (slugOf.get(a.serviceId) ?? "").localeCompare(slugOf.get(b.serviceId) ?? ""),
    );
  if (!best) return { score: null, topServiceId: null, breakdown: [] };

  const priority = priorityOf.get(best.serviceId) ?? 1;
  const source = input.sources.reduce<{ name: string; weight: number } | undefined>(
    (top, s) =>
      !top ||
      s.weight > top.weight ||
      (s.weight === top.weight && s.name.localeCompare(top.name) < 0)
        ? s
        : top,
    undefined,
  );
  const newest = input.newestEvidence(best.serviceId);
  const fresh = freshness(newest?.at ?? null, input.now);
  const region = input.facts.region ?? "unknown";
  const band = teamSizeBand(input.facts.teamSize);
  const regionWeight = input.weights.regions[region] ?? 1;
  const teamWeight = input.weights.teamSize[band] ?? 1;
  const days = newest ? Math.floor((input.now.getTime() - newest.at.getTime()) / DAY_MS) : 0;

  const breakdown: Factor[] = [
    {
      name: "fit",
      value: best.adjustedScore,
      reason: fitReason(best),
    },
    { name: "priority", value: priority, reason: `service ${slugOf.get(best.serviceId)}` },
    {
      name: "source",
      value: source?.weight ?? 1,
      reason: source
        ? `${source.name} ${source.weight.toFixed(2).replace(/(\.\d)0$/, "$1")}`
        : "no sources, default 1",
    },
    {
      name: "freshness",
      value: fresh,
      reason: newest ? `${newest.label} first seen ${daysAgoText(days)}` : "no dated evidence",
    },
    { name: "region", value: regionWeight, reason: region },
    { name: "team_size", value: teamWeight, reason: band },
  ];
  for (const m of input.matches(best.serviceId)) {
    if (m.rank != null) breakdown.push({ name: "rule", value: m.rank, reason: m.label });
  }
  const product = breakdown.reduce((acc, f) => acc * f.value, 1);
  return {
    score: Math.round(product * 10) / 10,
    topServiceId: best.serviceId,
    breakdown,
  };
}

function fitReason(fit: FitState): string {
  const held =
    fit.citationsTotal === 0
      ? `${fit.score}, no citations`
      : `${fit.score} × ${fit.citationsHeld} of ${fit.citationsTotal} citations hold`;
  return fit.ratings ? `${held} · ${ratingCounts(fit.ratings)}` : held;
}

function daysAgoText(days: number): string {
  if (days < 1) return "today";
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** willy's verdict: ready when a ranking fit reaches the cutoff, else new with the reason it is not a fit, or with none while fits are pending. */
export function willyVerdict(
  results: RuleResult[],
  fitStates: FitState[],
  cutoff: number,
): { status: "new" | "ready"; reason: Verdict | null } {
  if (fitStates.some((f) => f.ranks && f.adjustedScore >= cutoff)) {
    return { status: "ready", reason: null };
  }
  const passing = results.filter((r) => r.passed);
  if (results.length > 0 && passing.length === 0) {
    return { status: "new", reason: "no_service_passes" };
  }
  const passingFits = passing.flatMap((r) => fitStates.filter((f) => f.serviceId === r.serviceId));
  if (passing.length > 0 && passingFits.length === passing.length) {
    return {
      status: "new",
      reason: passingFits.every((f) => f.llmDisqualified) ? "llm_disqualified" : "below_cutoff",
    };
  }
  return { status: "new", reason: null };
}
