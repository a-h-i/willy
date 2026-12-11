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
