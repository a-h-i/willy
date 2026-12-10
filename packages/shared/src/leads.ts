import { z } from "zod";
import { LeadStatusSchema, LifecycleSegmentSchema } from "./lifecycle";
import { numberBetween } from "./numbers";
import { pageSchema } from "./pagination";
import { CompanyDetailSchema } from "./views";

export const LeadDetailSchema = z.object({
  company: CompanyDetailSchema,
  status: LeadStatusSchema,
  statusAt: z.iso.datetime(),
  prospect: z.boolean(),
  userActed: z.boolean(),
  probablyCold: z.boolean(),
  probablyColdDays: z.number().int(),
  lifecycle: z.array(LifecycleSegmentSchema),
  pitched: z.array(z.object({ slug: z.string().nullable(), name: z.string() })),
});
export type LeadDetail = z.infer<typeof LeadDetailSchema>;

export const LeadSettingsSchema = z.object({
  probablyColdDays: numberBetween(1, 365, { whole: true }).default(21),
});
export type LeadSettings = z.infer<typeof LeadSettingsSchema>;

/** A change to the lead settings: the keys present replace the stored ones. */
export const LeadSettingsPatchSchema = z.object({
  probablyColdDays: numberBetween(1, 365, { whole: true }).optional(),
});
export type LeadSettingsPatch = z.infer<typeof LeadSettingsPatchSchema>;

export const LeadCardSchema = z.object({
  companyId: z.uuid(),
  name: z.string(),
  domain: z.string(),
  status: LeadStatusSchema,
  statusAt: z.iso.datetime(),
  lastActivityAt: z.iso.datetime(),
  prospect: z.boolean(),
  probablyCold: z.boolean(),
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

/** The most sources the Ready filter takes. */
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
    ...(query.sources?.length && { sources: query.sources.join(",") }),
  };
}

export const OlderIncludeSchema = z.enum(["disqualified", "fitting"]);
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
  disqualified: count,
  hidden: count,
});
export type LeadSummary = z.infer<typeof LeadSummarySchema>;
