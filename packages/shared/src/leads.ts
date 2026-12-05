import { z } from "zod";
import { CompanyFactsSchema, RegionSchema, TeamSizeBandSchema } from "./facts";
import { FitResearchSchema, FitTriggerSchema } from "./fit-snapshot";
import { FitIndustrySchema, RatingLevelSchema } from "./fits";
import { KeywordOriginSchema } from "./industries";
import { LeadStatusSchema, LifecycleSegmentSchema, VerdictSchema } from "./lifecycle";
import { numberBetween } from "./numbers";
import { pageSchema } from "./pagination";
import { BriefSourceSchema } from "./research";
import { ServiceSlugSchema } from "./services";
import { EnrichStepSchema, PageKindSchema, SignalSchema } from "./signals";
import { TRAITS } from "./traits";
import { CompanyDetailSchema } from "./views";

export const StatusReasonSchema = VerdictSchema.nullable();
export type StatusReason = z.infer<typeof StatusReasonSchema>;

/** The service a lead ranks by, with its fit score. */
const TopServiceSchema = z.object({ slug: z.string(), name: z.string(), fitScore: z.number() });

export const FactorSchema = z.object({
  name: z.enum(["fit", "priority", "source", "freshness", "region", "team_size", "rule"]),
  value: z.number(),
  reason: z.string(),
});
export type Factor = z.infer<typeof FactorSchema>;

/** A lead's headline claim; `label` and `key` name the sentence's first citation, null when uncited. */
export const WhySchema = z.object({
  text: z.string(),
  uncited: z.boolean(),
  label: z.string().nullable(),
  key: z.string().nullable(),
});
export type Why = z.infer<typeof WhySchema>;

const weight = numberBetween(0, 1);

const regionWeights = z.record(z.enum([...RegionSchema.options, "unknown"]), weight);
const teamSizeWeights = z.record(TeamSizeBandSchema, weight);

export const RankingWeightsSchema = z.object({
  regions: regionWeights.default({ europe: 1, us_canada: 0.8, remote: 0.9, other: 1, unknown: 1 }),
  teamSize: teamSizeWeights.default({
    "1-10": 1,
    "11-50": 1,
    "51-200": 1,
    "201+": 1,
    unknown: 1,
  }),
  qualifyCutoff: numberBetween(0, 100, { whole: true }).default(50),
});
export type RankingWeights = z.infer<typeof RankingWeightsSchema>;

export const CitationViewSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("signal"),
    key: z.string(),
    signal: SignalSchema,
    firstSeenAt: z.iso.datetime(),
    flagged: z.boolean(),
  }),
  z.object({
    source: z.literal("page"),
    url: z.string(),
    kind: PageKindSchema,
    excerpt: z.string(),
    fetchedAt: z.iso.datetime(),
  }),
  z.object({
    source: z.literal("web"),
    key: z.string(),
    url: z.string(),
    title: z.string(),
    citedText: z.string(),
    researchedAt: z.iso.datetime(),
  }),
]);
export type CitationView = z.infer<typeof CitationViewSchema>;

/** A rule's signal as the fit saw it; `signal` is null when the key is in neither the fit's citations nor its dossier. */
export const SnapshotRuleSignalSchema = z.object({
  key: z.string(),
  signal: SignalSchema.nullable(),
  firstSeenAt: z.iso.datetime().nullable(),
  flagged: z.boolean(),
});
export type SnapshotRuleSignal = z.infer<typeof SnapshotRuleSignalSchema>;

export const SnapshotRuleMatchViewSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  points: z.number().nullable(),
  disqualify: z.boolean(),
  rank: z.number().nullable().optional(),
  signals: z.array(SnapshotRuleSignalSchema),
  checked: z.array(z.object({ step: EnrichStepSchema, at: z.string() })),
});
export type SnapshotRuleMatchView = z.infer<typeof SnapshotRuleMatchViewSchema>;

export const SnapshotRuleMissViewSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  points: z.number().nullable(),
  disqualify: z.boolean(),
  rank: z.number().nullable().optional(),
  reason: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("none") }),
    z.object({ kind: z.literal("fact"), known: z.boolean() }),
    z.object({
      kind: z.literal("short"),
      needed: z.number(),
      found: z.number(),
      signals: z.array(SnapshotRuleSignalSchema),
    }),
    z.object({ kind: z.literal("present"), signals: z.array(SnapshotRuleSignalSchema) }),
    z.object({ kind: z.literal("pending"), steps: z.array(EnrichStepSchema) }),
    z.object({ kind: z.literal("unresearched") }),
  ]),
});
export type SnapshotRuleMissView = z.infer<typeof SnapshotRuleMissViewSchema>;

/** One fit, rendered from its own snapshot. */
export const FitSnapshotViewSchema = z.object({
  id: z.uuid(),
  seq: z.number().int(),
  serviceSlug: z.string(),
  serviceName: z.string(),
  createdAt: z.iso.datetime(),
  trigger: FitTriggerSchema,
  score: z.number(),
  adjustedScore: z.number(),
  citationsHeld: z.number().int(),
  citationsTotal: z.number().int(),
  rationale: z.array(
    z.object({ text: z.string(), citations: z.array(CitationViewSchema), uncited: z.boolean() }),
  ),
  disqualifiers: z.array(
    z.object({ text: z.string(), citations: z.array(CitationViewSchema), counts: z.boolean() }),
  ),
  ratings: z
    .array(
      z.object({
        target: z.string(),
        evidence: RatingLevelSchema,
        citations: z.array(CitationViewSchema),
      }),
    )
    .nullable(),
  rules: z
    .object({
      score: z.number(),
      threshold: z.number(),
      passed: z.boolean(),
      disqualified: z.boolean(),
      matches: z.array(SnapshotRuleMatchViewSchema),
      misses: z.array(SnapshotRuleMissViewSchema),
    })
    .nullable(),
  ruleScore: z.number(),
  industries: z.array(FitIndustrySchema),
  contactedAt: z.array(z.iso.datetime()),
  model: z.string(),
  lane: z.enum(["local_llm", "remote_llm"]),
  promptVersion: z.string(),
  promptHash: z.string(),
  workerBuild: z.string(),
  apiBuild: z.string(),
  research: FitResearchSchema,
});
export type FitSnapshotView = z.infer<typeof FitSnapshotViewSchema>;

export const FitHistoryPageSchema = z.object({
  total: z.number().int(),
  offset: z.number().int(),
  items: z.array(FitSnapshotViewSchema),
});
export type FitHistoryPage = z.infer<typeof FitHistoryPageSchema>;

/** A company's research as the Lead page and MCP show it: its current brief with the traits read from it, or why there is none. */
export const LeadResearchViewSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("done"),
    provider: z.string(),
    model: z.string(),
    researchedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    brief: z.string(),
    sources: z.array(BriefSourceSchema),
    traits: z.array(
      z.object({
        trait: z.enum(TRAITS),
        answer: z.string(),
        reason: z.string(),
        sources: z.array(z.number().int()),
      }),
    ),
    traitsMissing: z.boolean(),
  }),
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("waiting") }),
  z.object({ state: z.literal("failed"), reason: z.string() }),
  z.object({ state: z.literal("skipped"), reason: z.enum(["disqualified", "no_worker"]) }),
]);
export type LeadResearchView = z.infer<typeof LeadResearchViewSchema>;

/** A service's current fit with its live standing; `total` counts every fit the service has had. */
export const LeadFitSchema = z.object({
  serviceSlug: z.string(),
  serviceName: z.string(),
  total: z.number().int(),
  rulesPass: z.boolean(),
  ranks: z.boolean(),
  latest: FitSnapshotViewSchema,
});
export type LeadFit = z.infer<typeof LeadFitSchema>;

const RuleSignalViewSchema = z.object({
  key: z.string(),
  signal: SignalSchema,
  firstSeenAt: z.iso.datetime(),
  flagged: z.boolean(),
});

export const RuleMatchViewSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  points: z.number().nullable(),
  disqualify: z.boolean(),
  rank: z.number().nullable().optional(),
  signals: z.array(RuleSignalViewSchema),
  checked: z.array(z.object({ step: EnrichStepSchema, at: z.iso.datetime() })),
});
export type RuleMatchView = z.infer<typeof RuleMatchViewSchema>;

export const RuleMissViewSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  points: z.number().nullable(),
  disqualify: z.boolean(),
  rank: z.number().nullable().optional(),
  reason: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("none") }),
    z.object({ kind: z.literal("fact"), known: z.boolean() }),
    z.object({
      kind: z.literal("short"),
      needed: z.number(),
      found: z.number(),
      signals: z.array(RuleSignalViewSchema),
    }),
    z.object({ kind: z.literal("present"), signals: z.array(RuleSignalViewSchema) }),
    z.object({ kind: z.literal("pending"), steps: z.array(EnrichStepSchema) }),
    z.object({ kind: z.literal("unresearched") }),
  ]),
});
export type RuleMissView = z.infer<typeof RuleMissViewSchema>;

export const ServiceEvaluationViewSchema = z.object({
  serviceSlug: z.string(),
  serviceName: z.string(),
  score: z.number(),
  threshold: z.number(),
  passed: z.boolean(),
  disqualified: z.boolean(),
  matches: z.array(RuleMatchViewSchema),
  misses: z.array(RuleMissViewSchema),
});
export type ServiceEvaluationView = z.infer<typeof ServiceEvaluationViewSchema>;

/** One of a company's live industry tags, with the keyword that matched it best. */
export const LeadIndustrySchema = z.object({
  key: z.string(),
  label: z.string(),
  score: z.number(),
  keyword: z.string().nullable(),
  origin: KeywordOriginSchema.nullable(),
});
export type LeadIndustry = z.infer<typeof LeadIndustrySchema>;

export const LeadDetailSchema = z.object({
  company: CompanyDetailSchema,
  facts: CompanyFactsSchema,
  status: LeadStatusSchema,
  statusReason: StatusReasonSchema,
  statusAt: z.iso.datetime(),
  prospect: z.boolean(),
  userActed: z.boolean(),
  probablyCold: z.boolean(),
  probablyColdDays: z.number().int(),
  lifecycle: z.array(LifecycleSegmentSchema),
  pitched: z.array(z.object({ slug: z.string().nullable(), name: z.string() })),
  score: z.number().nullable(),
  topService: TopServiceSchema.nullable(),
  breakdown: z.array(FactorSchema),
  qualifyCutoff: z.number(),
  industries: z.array(LeadIndustrySchema),
  fits: z.array(LeadFitSchema),
  research: LeadResearchViewSchema,
  evaluations: z.array(ServiceEvaluationViewSchema),
  flagCounts: z.record(z.string(), z.number().int()),
  activeFitJobs: z.array(z.string()),
  evaluationPending: z.boolean(),
  /** When a failed re-evaluation is next tried; null unless one is waiting out its backoff. */
  evaluationRetryAt: z.iso.datetime().nullable(),
});
export type LeadDetail = z.infer<typeof LeadDetailSchema>;

export const RequalifyResultSchema = z.object({
  queued: z.number().int(),
  skipped: z.array(
    z.object({ service: z.string(), reason: z.enum(["running", "waiting_for_facts"]) }),
  ),
});
export type RequalifyResult = z.infer<typeof RequalifyResultSchema>;

export const ServiceRequalifyResultSchema = z.object({
  queued: z.number().int(),
  skipped: z.array(
    z.object({ reason: z.enum(["running", "waiting_for_facts"]), count: z.number().int() }),
  ),
});
export type ServiceRequalifyResult = z.infer<typeof ServiceRequalifyResultSchema>;

export const FlagCountsSchema = z.record(z.string(), z.number().int());
export type FlagCounts = z.infer<typeof FlagCountsSchema>;

export const LeadSettingsSchema = z.object({
  probablyColdDays: numberBetween(1, 365, { whole: true }).default(21),
  postSearch: z.boolean().default(false),
  postRetentionDays: numberBetween(30, 3650, { whole: true }).default(365),
});
export type LeadSettings = z.infer<typeof LeadSettingsSchema>;

/** A change to the lead settings: the keys present replace the stored ones. */
export const LeadSettingsPatchSchema = z.object({
  probablyColdDays: numberBetween(1, 365, { whole: true }).optional(),
  postSearch: z.boolean().optional(),
  postRetentionDays: numberBetween(30, 3650, { whole: true }).optional(),
});
export type LeadSettingsPatch = z.infer<typeof LeadSettingsPatchSchema>;

export const LeadCardSchema = z.object({
  companyId: z.uuid(),
  name: z.string(),
  domain: z.string(),
  status: LeadStatusSchema,
  statusReason: StatusReasonSchema,
  statusAt: z.iso.datetime(),
  lastActivityAt: z.iso.datetime(),
  prospect: z.boolean(),
  probablyCold: z.boolean(),
  score: z.number().nullable(),
  topService: TopServiceSchema.nullable(),
  breakdown: z.array(FactorSchema),
  why: WhySchema.nullable(),
  /** The best current fit was made while research was waiting, failed or skipped. */
  notResearched: z.boolean(),
  pitched: z.array(z.string()),
  firstSource: z.string().nullable(),
  otherSources: z.number().int().min(0),
  latestEntry: z
    .object({
      text: z.string(),
      author: z.object({ id: z.uuid(), name: z.string() }),
      at: z.iso.datetime(),
    })
    .nullable(),
});
export type LeadCard = z.infer<typeof LeadCardSchema>;

export const LeadCardPageSchema = pageSchema(LeadCardSchema);
export type LeadCardPage = z.infer<typeof LeadCardPageSchema>;

/** The most services or sources the Ready filter takes. */
export const READY_FILTER_MAX = 50;

/** A source id in the Ready filter. */
export const SourceIdSchema = z.uuid();

const commaList = z.string().transform((s) => s.split(",").filter((part) => part !== ""));
const orNone = (list: string[] | undefined) => (list?.length ? list : undefined);

/** The Ready board's search and filters, as they travel in a query string. */
export const ReadyQuerySchema = z.object({
  q: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().optional(),
  ),
  services: commaList
    .pipe(z.array(ServiceSlugSchema).max(READY_FILTER_MAX))
    .transform(orNone)
    .optional(),
  sources: commaList
    .pipe(z.array(SourceIdSchema).max(READY_FILTER_MAX))
    .transform(orNone)
    .optional(),
});
export type ReadyQuery = z.infer<typeof ReadyQuerySchema>;

/** The query-string params of a Ready query, with only the keys that are set. */
export function readyQueryParams(query: ReadyQuery): Record<string, string> {
  return {
    ...(query.q && { q: query.q }),
    ...(query.services?.length && { services: query.services.join(",") }),
    ...(query.sources?.length && { sources: query.sources.join(",") }),
  };
}

export const OlderIncludeSchema = z.enum(["rejections", "disqualified", "fitting"]);
export type OlderInclude = z.infer<typeof OlderIncludeSchema>;

const count = z.number().int();

export const LeadSummarySchema = z.object({
  asOf: z.iso.datetime(),
  ready: count,
  newlyReady: count,
  contacted: count,
  inTalks: count,
  older: count,
  fitting: count,
  rejections: z.object({ below_cutoff: count, llm_disqualified: count, no_service_passes: count }),
  disqualified: count,
  hidden: count,
});
export type LeadSummary = z.infer<typeof LeadSummarySchema>;
