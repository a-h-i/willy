import { z } from "zod";
import { CandidateFactsSchema } from "./companies";
import { numberBetween } from "./numbers";
import { pageSchema } from "./pagination";
import { FiltersSchema, SourceConfigSchemas } from "./plugins";
import { EnrichStepSchema, PageKindSchema, SignalSchema } from "./signals";

export const SourceRunSummarySchema = z.object({
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  found: z.number().int(),
  dropped: z.number().int(),
  created: z.number().int(),
  merged: z.number().int(),
  dropReasons: z.record(z.string(), z.number().int()),
});
export type SourceRunSummary = z.infer<typeof SourceRunSummarySchema>;

export const PendingRunSchema = z.object({
  state: z.enum(["queued", "running"]),
  since: z.iso.datetime(),
});
export type PendingRun = z.infer<typeof PendingRunSchema>;

const sourceBase = {
  id: z.uuid(),
  name: z.string(),
  filters: FiltersSchema,
  filterVersion: z.number().int(),
  intervalMinutes: z.number().int(),
  maxNewPerRun: z.number().int(),
  enabled: z.boolean(),
  weight: numberBetween(0, 1),
  lastRun: SourceRunSummarySchema.nullable(),
  pendingRun: PendingRunSchema.nullable(),
};

export const ManualRefusalCodeSchema = z.enum(["exists", "blocklisted"]);
export type ManualRefusalCode = z.infer<typeof ManualRefusalCodeSchema>;

export const ManualRefusalSchema = z.object({
  error: z.literal("refused"),
  issues: z.array(
    z.object({
      path: z.tuple([z.literal("domain")]),
      code: ManualRefusalCodeSchema,
      message: z.string(),
      companyId: z.uuid().optional(),
    }),
  ),
});
export type ManualRefusal = z.infer<typeof ManualRefusalSchema>;

/** One add on the Manual source: who added which domain, and what came of it. */
export const ManualAddSchema = z.object({
  id: z.uuid(),
  domain: z.string(),
  at: z.iso.datetime(),
  by: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  outcome: z.enum(["added", ...ManualRefusalCodeSchema.options]),
  companyId: z.uuid().nullable(),
});
export type ManualAdd = z.infer<typeof ManualAddSchema>;

/** What came of one entry of a batch added to the Manual source. */
export const ManualBatchEntrySchema = z.object({
  input: z.string(),
  domain: z.string().nullable(),
  outcome: z.enum(["added", ...ManualRefusalCodeSchema.options, "invalid"]),
  message: z.string().nullable(),
  companyId: z.uuid().nullable(),
});
export type ManualBatchEntry = z.infer<typeof ManualBatchEntrySchema>;

export const ManualBatchResultSchema = z.object({
  results: z.array(ManualBatchEntrySchema),
  duplicates: z.number().int(),
});
export type ManualBatchResult = z.infer<typeof ManualBatchResultSchema>;

export const SourceViewSchema = z.discriminatedUnion("kind", [
  z.object({ ...sourceBase, kind: z.literal("yc"), config: SourceConfigSchemas.yc }),
  z.object({ ...sourceBase, kind: z.literal("hn"), config: SourceConfigSchemas.hn }),
  z.object({ ...sourceBase, kind: z.literal("list"), config: SourceConfigSchemas.list }),
  z.object({ ...sourceBase, kind: z.literal("ted"), config: SourceConfigSchemas.ted }),
  z.object({ ...sourceBase, kind: z.literal("uk_fts"), config: SourceConfigSchemas.uk_fts }),
  z.object({ ...sourceBase, kind: z.literal("uk_cf"), config: SourceConfigSchemas.uk_cf }),
  z.object({
    ...sourceBase,
    kind: z.literal("manual"),
    config: SourceConfigSchemas.manual,
    recentAdds: z.array(ManualAddSchema),
  }),
]);
export type SourceView = z.infer<typeof SourceViewSchema>;

const sourceSettings = {
  filters: FiltersSchema,
  intervalMinutes: numberBetween(1, 525_600, { whole: true }),
  maxNewPerRun: numberBetween(1, 10_000, { whole: true }),
  enabled: z.boolean(),
};

export const DEFAULT_FILTERS = FiltersSchema.parse({
  regionsInclude: [],
  regionsExclude: [],
  maxAgeDays: null,
});

export const CreateSourceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  config: SourceConfigSchemas.list,
  filters: FiltersSchema.default(() => DEFAULT_FILTERS),
  intervalMinutes: sourceSettings.intervalMinutes.default(1440),
  maxNewPerRun: sourceSettings.maxNewPerRun.default(200),
  enabled: sourceSettings.enabled.default(false),
});
export type CreateSource = z.infer<typeof CreateSourceSchema>;

/** The config is checked against the stored source's kind by the API. */
export const UpdateSourceSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  config: z.looseObject({}).optional(),
  filters: sourceSettings.filters.optional(),
  intervalMinutes: sourceSettings.intervalMinutes.optional(),
  maxNewPerRun: sourceSettings.maxNewPerRun.optional(),
  enabled: sourceSettings.enabled.optional(),
  weight: numberBetween(0, 1).optional(),
});
export type UpdateSource = z.infer<typeof UpdateSourceSchema>;

export const BlocklistSchema = z.object({
  domains: z.array(z.string().trim().toLowerCase().min(1).max(253)).max(10_000),
});
export type Blocklist = z.infer<typeof BlocklistSchema>;

export const CompanyRowSchema = z.object({
  id: z.uuid(),
  domain: z.string(),
  name: z.string(),
  sources: z.array(z.string()),
  signalCount: z.number().int(),
  lastEnrichedAt: z.iso.datetime().nullable(),
});
export type CompanyRow = z.infer<typeof CompanyRowSchema>;

export const CompanyListSchema = pageSchema(CompanyRowSchema);
export type CompanyList = z.infer<typeof CompanyListSchema>;

export const CompanyDetailSchema = z.object({
  id: z.uuid(),
  domain: z.string(),
  name: z.string(),
  firstSeenAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  lastEnrichedAt: z.iso.datetime().nullable(),
  sources: z.array(
    z.object({ name: z.string(), sourceUrl: z.string(), facts: CandidateFactsSchema }),
  ),
  signals: z.array(z.object({ step: EnrichStepSchema, signals: z.array(SignalSchema) })),
  pages: z.array(
    z.object({
      url: z.string(),
      kind: PageKindSchema,
      fetchedAt: z.iso.datetime(),
      chars: z.number().int(),
    }),
  ),
});
export type CompanyDetail = z.infer<typeof CompanyDetailSchema>;
