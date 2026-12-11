import { z } from "zod";
import { ServiceSlugSchema } from "./services";

export const RatingLevelSchema = z.enum(["none", "weak", "partial", "strong"]);
export type RatingLevel = z.infer<typeof RatingLevelSchema>;

const RATING_POINTS: Record<RatingLevel, number> = { none: 0, weak: 1, partial: 2, strong: 3 };

/** The fit score of per-target ratings: their points as a share of all strong, 0 to 100. */
export function fitScore(levels: RatingLevel[]): number {
  const points = levels.reduce((sum, level) => sum + RATING_POINTS[level], 0);
  return Math.round((100 * points) / (3 * Math.max(1, levels.length)));
}

/** A cited claim of a fit; each citation is a dossier ref, the first 12 hex digits of an evidence id. */
const ClaimSchema = z.object({ text: z.string(), citations: z.array(z.string()) });

export const FitRatingSchema = z.object({
  evidence: RatingLevelSchema,
  citations: z.array(z.string()),
});
export type FitRating = z.infer<typeof FitRatingSchema>;

/** A `fit` finding's value: the model's judgement of one service, with ratings by target key (`t1`, `t2`, …) or a score when the service has no target signals. */
export const FitValueSchema = z.object({
  service: ServiceSlugSchema,
  url: z.string(),
  rationale: z.array(ClaimSchema),
  disqualifiers: z.array(ClaimSchema),
  ratings: z.record(z.string(), FitRatingSchema).optional(),
  score: z.number().int().min(0).max(100).optional(),
});
export type FitValue = z.infer<typeof FitValueSchema>;

/** The fit with each target key (`t1`, `t2`, …, not part of a name such as `t3.micro`) in its claims' texts replaced by the quoted text of that target signal; a key with no such signal stays. */
export function withSignalTexts(fit: FitValue, targetSignals: string[]): FitValue {
  const name = (text: string) =>
    text.replace(/\bt(\d+)\b(?![.-]\w)/g, (key, n: string) => {
      const signal = targetSignals[Number(n) - 1];
      return signal === undefined ? key : `"${signal}"`;
    });
  const named = (claims: FitValue["rationale"]) =>
    claims.map((claim) => ({ ...claim, text: name(claim.text) }));
  return { ...fit, rationale: named(fit.rationale), disqualifiers: named(fit.disqualifiers) };
}

export const RuleEffectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("points"), points: z.number().int().min(1).max(100) }),
  z.object({ kind: z.literal("disqualify") }),
]);

/** A matched rule that holds for a service: its node, label and effect. */
export const RuleHitSchema = z.object({
  nodeId: z.string(),
  label: z.string(),
  effect: RuleEffectSchema,
});
export type RuleHit = z.infer<typeof RuleHitSchema>;

/** How much the fit and the rule points weigh in a score. */
export const RankWeightsSchema = z.object({
  fit: z.number().min(0).max(1),
  rules: z.number().min(0).max(1),
});
export type RankWeights = z.infer<typeof RankWeightsSchema>;

/** What a readiness row keeps beside its score: the pipeline version that wrote it, the parts of the score, the fit it copied, the fit's refs resolved to evidence ids and the service's target signals (in `t1`, `t2`, … order) and disqualifiers as they were when it was written. */
export const ReadinessDetailSchema = z.object({
  pipeline: z.object({ id: z.uuid(), name: z.string(), version: z.number().int() }),
  weights: RankWeightsSchema,
  fitScore: z.number().int().nullable(),
  rulePoints: z.number().int(),
  hits: z.array(RuleHitSchema),
  fit: FitValueSchema.nullable(),
  citations: z.array(z.object({ ref: z.string(), evidenceId: z.uuid().nullable() })),
  service: z.object({ targetSignals: z.array(z.string()), disqualifiers: z.array(z.string()) }),
});
export type ReadinessDetail = z.infer<typeof ReadinessDetailSchema>;

/** A finding a readiness row cites, read at request time: its kind, its URL, title and quote when it has them, and whether it is flagged. */
export const CitedEvidenceSchema = z.object({
  id: z.uuid(),
  ref: z.string(),
  kind: z.string(),
  url: z.string().nullable(),
  title: z.string().nullable(),
  quote: z.string().nullable(),
  flagged: z.boolean(),
});
export type CitedEvidence = z.infer<typeof CitedEvidenceSchema>;

/** A lead's latest readiness row for one active service, with the evidence it cites. */
export const ServiceReadinessSchema = z.object({
  service: z.object({ slug: z.string(), name: z.string() }),
  score: z.number().int(),
  disqualified: z.boolean(),
  createdAt: z.iso.datetime(),
  detail: ReadinessDetailSchema,
  evidence: z.array(CitedEvidenceSchema),
});
export type ServiceReadiness = z.infer<typeof ServiceReadinessSchema>;

/** A lead's readiness: a row per active service, the best first and disqualified ones last. */
export const LeadReadinessSchema = z.object({ services: z.array(ServiceReadinessSchema) });
export type LeadReadiness = z.infer<typeof LeadReadinessSchema>;
