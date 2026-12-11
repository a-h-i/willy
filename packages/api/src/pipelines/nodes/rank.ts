import {
  type FitValue,
  FitValueSchema,
  fitScore,
  type RankWeights,
  RankWeightsSchema,
  type RuleHit,
  RuleHitSchema,
  ServiceSlugSchema,
} from "@willy/shared";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { services } from "../../db/schema";
import { type NodeResult, registerNodeType } from "../../engine";
import { pointsRuleFor, ruleHitsFor } from "./rule";

/** One active service's score as a rank computed it. */
export const ServiceScoreSchema = z.object({
  service: ServiceSlugSchema,
  score: z.number().int().min(0).max(100),
  disqualified: z.boolean(),
  fitScore: z.number().int().nullable(),
  rulePoints: z.number().int(),
  hits: z.array(RuleHitSchema),
  fitEvidenceId: z.uuid().nullable(),
});
export type ServiceScore = z.infer<typeof ServiceScoreSchema>;

/** A rank's outcome: its weights and a score per service active when it ran that has a fit or a matched rule. */
export const RankOutcomeSchema = z.object({
  weights: RankWeightsSchema,
  services: z.array(ServiceScoreSchema),
});
export type RankOutcome = z.infer<typeof RankOutcomeSchema>;

const ConfigSchema = z
  .object({
    weights: z
      .object({
        fit: z.number().min(0).max(1).default(0.8),
        rules: z.number().min(0).max(1).default(0.2),
      })
      .default({ fit: 0.8, rules: 0.2 }),
  })
  .superRefine(({ weights }, ctx) => {
    if (weights.fit === 0 && weights.rules === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["weights"],
        message: "fit and rules may not both be 0",
      });
    }
  });

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A fit finding of this run with its evidence id. */
interface UpstreamFit {
  evidenceId: string;
  value: FitValue;
}

/** The newest upstream `fit` finding per service, the greater evidence id among those seen at once. */
function upstreamFits(results: Record<string, NodeResult>): Map<string, UpstreamFit> {
  const found = Object.values(results)
    .filter((result) => result.type === "fit")
    .flatMap((result) => result.findings)
    .filter((finding) => finding.kind === "fit")
    .flatMap((finding) => {
      const parsed = FitValueSchema.safeParse(finding.value);
      return parsed.success
        ? [{ evidenceId: finding.evidenceId, value: parsed.data, seenAt: finding.seenAt }]
        : [];
    })
    .sort((a, b) => byText(a.seenAt, b.seenAt) || byText(a.evidenceId, b.evidenceId));
  return new Map(found.map(({ evidenceId, value }) => [value.service, { evidenceId, value }]));
}

/** The fit's own score: its ratings as a share of all strong, a rating without citations counted as none, or the score it gave. */
function scoreOfFit(value: FitValue): number | null {
  if (value.ratings) {
    return fitScore(
      Object.values(value.ratings).map((r) => (r.citations.length === 0 ? "none" : r.evidence)),
    );
  }
  return value.score ?? null;
}

/** A service's score: 0 when disqualified, else the weighted mean of its parts (the fit when it has one, rule points when a points rule holds for it, 0 when none matched), 0 when their weights are 0. */
function scoreService(
  service: string,
  hits: RuleHit[],
  pointsRule: boolean,
  fit: UpstreamFit | undefined,
  weights: RankWeights,
): ServiceScore {
  const disqualified =
    hits.some((h) => h.effect.kind === "disqualify") || (fit?.value.disqualifiers.length ?? 0) > 0;
  const pointHits = hits.flatMap((h) => (h.effect.kind === "points" ? [h.effect.points] : []));
  const rulePoints = Math.min(
    100,
    pointHits.reduce((sum, p) => sum + p, 0),
  );
  const fitPart = fit ? scoreOfFit(fit.value) : null;
  const parts: [number, number][] = [];
  if (fitPart !== null) parts.push([fitPart, weights.fit]);
  if (pointsRule) parts.push([rulePoints, weights.rules]);
  const total = parts.reduce((sum, [, w]) => sum + w, 0);
  const mean = total === 0 ? 0 : parts.reduce((sum, [v, w]) => sum + v * w, 0) / total;
  return {
    service,
    score: disqualified ? 0 : Math.round(mean),
    disqualified,
    fitScore: fitPart,
    rulePoints,
    hits,
    fitEvidenceId: fit?.evidenceId ?? null,
  };
}

registerNodeType(
  {
    type: "rank",
    label: "Rank",
    configSchema: ConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async (ctx) => {
    const { weights } = ctx.node.config;
    const active = await ctx.tx
      .select({ slug: services.slug })
      .from(services)
      .where(eq(services.active, true))
      .orderBy(asc(services.slug));
    const results = await ctx.results();
    const fits = upstreamFits(results);
    const scores = active.flatMap(({ slug }) => {
      const hits = ruleHitsFor(results, slug);
      const fit = fits.get(slug);
      if (!fit && hits.length === 0) return [];
      return [scoreService(slug, hits, pointsRuleFor(results, slug), fit, weights)];
    });
    const outcome: RankOutcome = { weights, services: scores };
    return { ports: ["out"], outcome };
  },
);
