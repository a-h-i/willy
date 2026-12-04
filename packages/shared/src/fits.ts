import { z } from "zod";
import { CandidateFactsSchema } from "./companies";
import { CompanyFactsSchema } from "./facts";
import { PageKindSchema, SignalSchema } from "./signals";

export const RatingLevelSchema = z.enum(["none", "weak", "partial", "strong"]);
export type RatingLevel = z.infer<typeof RatingLevelSchema>;

export const RATING_POINTS: Record<RatingLevel, number> = {
  none: 0,
  weak: 1,
  partial: 2,
  strong: 3,
};

/** The fit score of per-target ratings: their points as a share of all strong, 0 to 100. */
export function fitScore(levels: RatingLevel[]): number {
  const points = levels.reduce((sum, l) => sum + RATING_POINTS[l], 0);
  return Math.round((100 * points) / (3 * Math.max(1, levels.length)));
}

const COUNTED_LEVELS = ["strong", "partial", "weak"] as const;

/** The ratings as counts per level, e.g. "2 strong, 1 partial of 4 targets". */
export function ratingCounts(levels: RatingLevel[]): string {
  const counts = COUNTED_LEVELS.flatMap((level) => {
    const n = levels.filter((l) => l === level).length;
    return n ? [`${n} ${level}`] : [];
  });
  return `${counts.length ? counts.join(", ") : "none"} of ${levels.length} targets`;
}

const RATING_CITATIONS_MAX = 50;

export const FitRatingSchema = z.object({
  evidence: RatingLevelSchema,
  citations: z.array(z.string().max(20)).max(RATING_CITATIONS_MAX),
});
export type FitRating = z.infer<typeof FitRatingSchema>;

function claims<C extends z.ZodType>(cites: (max: number) => C) {
  return {
    rationale: z
      .array(z.object({ text: z.string().min(1).max(500), citations: cites(10) }))
      .min(1)
      .max(8),
    disqualifiers: z
      .array(z.object({ text: z.string().min(1).max(200), citations: cites(5) }))
      .max(5),
  };
}

const ScoreSchema = z.number().int().min(0).max(100);

function fitOutput<C extends z.ZodType>(cites: (max: number) => C) {
  return z.object({ ...claims(cites), score: ScoreSchema });
}

/** Citations limited to the given dossier refs. */
function refCites(refs: string[]) {
  const [first, ...rest] = refs;
  return (max: number) =>
    first === undefined ? z.array(z.never()).max(0) : z.array(z.enum([first, ...rest])).max(max);
}

/** Model output schema whose citations may only name the given dossier refs. */
export function fitOutputSchema(refs: string[]) {
  return fitOutput(refCites(refs));
}

export type FitOutputV3 = Pick<FitOutput, "rationale" | "disqualifiers"> &
  ({ score: number } | { ratings: FitRating[] });

/** qualify-v3 output: one rating per target signal, or a score when the service has none. */
export function fitOutputSchemaV3(refs: string[], targets: number): z.ZodType<FitOutputV3> {
  const cites = refCites(refs);
  if (targets === 0) return z.object({ ...claims(cites), score: ScoreSchema });
  return z.object({
    ...claims(cites),
    ratings: z
      .array(z.object({ evidence: RatingLevelSchema, citations: cites(RATING_CITATIONS_MAX) }))
      .length(targets),
  });
}

/** A fit output with each rating's citations cut to the first 50; every other violation is left for the schema to refuse. */
export function normalizeFitOutput(output: unknown): { output: unknown; trimmed: number } {
  if (typeof output !== "object" || output === null || !("ratings" in output)) {
    return { output, trimmed: 0 };
  }
  const { ratings } = output;
  if (!Array.isArray(ratings)) return { output, trimmed: 0 };
  let trimmed = 0;
  const cut = ratings.map((r: unknown) => {
    if (typeof r !== "object" || r === null || !("citations" in r)) return r;
    const { citations } = r;
    if (!Array.isArray(citations) || citations.length <= RATING_CITATIONS_MAX) return r;
    trimmed++;
    return { ...r, citations: citations.slice(0, RATING_CITATIONS_MAX) };
  });
  return { output: { ...output, ratings: cut }, trimmed };
}

export const FitOutputSchema = fitOutput((max) => z.array(z.string().max(20)).max(max));
export type FitOutput = z.infer<typeof FitOutputSchema>;

export const DossierSignalSchema = SignalSchema.and(
  z.object({ ref: z.string().regex(/^s\d{1,3}$/), key: z.string(), firstSeenAt: z.iso.datetime() }),
);
export type DossierSignal = z.infer<typeof DossierSignalSchema>;

export const DossierPageSchema = z.object({
  ref: z.string().regex(/^p\d{1,2}$/),
  url: z.string(),
  kind: PageKindSchema,
  excerpt: z.string().max(1500),
  fetchedAt: z.iso.datetime(),
});
export type DossierPage = z.infer<typeof DossierPageSchema>;

/** An industry tag a fit saw on its company, with the score it had then. */
export const FitIndustrySchema = z.object({
  key: z.string(),
  label: z.string(),
  score: z.number(),
});
export type FitIndustry = z.infer<typeof FitIndustrySchema>;

export const DossierSchema = z.object({
  company: z.object({
    name: z.string(),
    domain: z.string(),
    facts: CompanyFactsSchema,
    sourceFacts: z.array(z.object({ source: z.string(), facts: CandidateFactsSchema })),
    industries: z.array(FitIndustrySchema).max(3).optional(),
  }),
  signals: z.array(DossierSignalSchema).max(150),
  ruleMatches: z.array(
    z.object({
      label: z.string(),
      points: z.number().nullable(),
      signalRefs: z.array(z.string()),
    }),
  ),
  pages: z.array(DossierPageSchema).max(8),
});
export type Dossier = z.infer<typeof DossierSchema>;

export function dossierRefs(d: Dossier): string[] {
  return [...d.signals.map((s) => s.ref), ...d.pages.map((p) => p.ref)];
}

/** A rating other than none needs a citation to count; a none rating cites nothing. */
export function normaliseRatings(ratings: FitRating[]): FitRating[] {
  return ratings.map((r) =>
    r.evidence === "none" || r.citations.length === 0 ? { evidence: "none", citations: [] } : r,
  );
}
