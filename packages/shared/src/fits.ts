import { z } from "zod";
import { CandidateFactsSchema } from "./companies";
import { CompanyFactsSchema } from "./facts";
import { BriefSourceSchema, MAX_BRIEF_CHARS, MAX_BRIEF_SOURCES } from "./research";
import { PageKindSchema, SignalSchema } from "./signals";
import { cutAtSpace } from "./text";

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

const RATIONALE_MAX = 8;
const RATIONALE_TEXT_MAX = 500;
const RATIONALE_CITATIONS_MAX = 10;
const DISQUALIFIERS_MAX = 5;
const DISQUALIFIER_TEXT_MAX = 200;
const DISQUALIFIER_CITATIONS_MAX = 5;

function claims<C extends z.ZodType>(cites: (max: number) => C) {
  return {
    rationale: z
      .array(
        z.object({
          text: z.string().min(1).max(RATIONALE_TEXT_MAX),
          citations: cites(RATIONALE_CITATIONS_MAX),
        }),
      )
      .min(1)
      .max(RATIONALE_MAX),
    disqualifiers: z
      .array(
        z.object({
          text: z.string().min(1).max(DISQUALIFIER_TEXT_MAX),
          citations: cites(DISQUALIFIER_CITATIONS_MAX),
        }),
      )
      .max(DISQUALIFIERS_MAX),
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

type Cut = { value: unknown; trimmed: number };

function cutList(value: unknown, max: number, each: (item: unknown) => Cut): Cut {
  if (!Array.isArray(value)) return { value, trimmed: 0 };
  const kept = value.slice(0, max).map(each);
  return {
    value: kept.map((k) => k.value),
    trimmed: value.length - kept.length + kept.reduce((n, k) => n + k.trimmed, 0),
  };
}

function cutField(item: unknown, field: string, cut: (value: unknown) => Cut): Cut {
  if (typeof item !== "object" || item === null || !(field in item)) {
    return { value: item, trimmed: 0 };
  }
  const { value, trimmed } = cut((item as Record<string, unknown>)[field]);
  return { value: { ...item, [field]: value }, trimmed };
}

function cutText(value: unknown, max: number): Cut {
  if (typeof value !== "string" || value.length <= max) return { value, trimmed: 0 };
  return { value: cutAtSpace(value, max), trimmed: 1 };
}

function cutClaims(value: unknown, max: number, textMax: number, citesMax: number): Cut {
  return cutList(value, max, (item) => {
    const text = cutField(item, "text", (v) => cutText(v, textMax));
    const cites = cutField(text.value, "citations", (v) =>
      cutList(v, citesMax, (c) => ({ value: c, trimmed: 0 })),
    );
    return { value: cites.value, trimmed: text.trimmed + cites.trimmed };
  });
}

/** A fit output with every count and length cap trimmed to its limit: claims to their maximum, their texts cut at the last space, their citations and each rating's citations to the first, and with `targets` the ratings to their first `targets`; every other violation is left for the schema to refuse. */
export function normalizeFitOutput(
  output: unknown,
  targets?: number,
): { output: unknown; trimmed: number } {
  if (typeof output !== "object" || output === null) return { output, trimmed: 0 };
  const parts: [string, (value: unknown) => Cut][] = [
    ["rationale", (v) => cutClaims(v, RATIONALE_MAX, RATIONALE_TEXT_MAX, RATIONALE_CITATIONS_MAX)],
    [
      "disqualifiers",
      (v) => cutClaims(v, DISQUALIFIERS_MAX, DISQUALIFIER_TEXT_MAX, DISQUALIFIER_CITATIONS_MAX),
    ],
    [
      "ratings",
      (v) =>
        cutList(v, targets || Number.POSITIVE_INFINITY, (r) =>
          cutField(r, "citations", (c) =>
            cutList(c, RATING_CITATIONS_MAX, (x) => ({ value: x, trimmed: 0 })),
          ),
        ),
    ],
  ];
  let trimmed = 0;
  const cut: Record<string, unknown> = { ...output };
  for (const [field, run] of parts) {
    if (!(field in cut)) continue;
    const result = run(cut[field]);
    cut[field] = result.value;
    trimmed += result.trimmed;
  }
  return { output: cut, trimmed };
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

/** The company's research brief as a fit reads it, with its sources as `w` refs. */
export const DossierResearchSchema = z.object({
  brief: z.string().max(MAX_BRIEF_CHARS),
  sources: z
    .array(BriefSourceSchema.extend({ ref: z.string().regex(/^w\d{1,2}$/) }))
    .max(MAX_BRIEF_SOURCES),
});
export type DossierResearch = z.infer<typeof DossierResearchSchema>;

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
  research: DossierResearchSchema.nullable().optional(),
});
export type Dossier = z.infer<typeof DossierSchema>;

export function dossierRefs(d: Dossier): string[] {
  return [
    ...d.signals.map((s) => s.ref),
    ...d.pages.map((p) => p.ref),
    ...(d.research?.sources.map((w) => w.ref) ?? []),
  ];
}

/** A rating other than none needs a citation to count; a none rating cites nothing. */
export function normaliseRatings(ratings: FitRating[]): FitRating[] {
  return ratings.map((r) =>
    r.evidence === "none" || r.citations.length === 0 ? { evidence: "none", citations: [] } : r,
  );
}
