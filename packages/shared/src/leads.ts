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

/** A lead's latest score for one service active now. */
export const CardReadinessSchema = z.object({
  service: z.object({ slug: z.string(), name: z.string() }),
  score: z.number().int(),
  disqualified: z.boolean(),
});
export type CardReadiness = z.infer<typeof CardReadinessSchema>;

export const LeadCardSchema = z.object({
  companyId: z.uuid(),
  name: z.string(),
  domain: z.string(),
  status: LeadStatusSchema,
  statusAt: z.iso.datetime(),
  /** When the lead became Ready at the request's cutoff: its move to ready, else its first score at the cutoff; null with neither. */
  readyAt: z.iso.datetime().nullable(),
  lastActivityAt: z.iso.datetime(),
  prospect: z.boolean(),
  probablyCold: z.boolean(),
  pitched: z.array(z.string()),
  /** The pipeline that found the company first, by name; null when none did. */
  firstFoundBy: z.string().nullable(),
  otherFoundBy: z.number().int().min(0),
  latestEntry: z
    .object({
      text: z.string(),
      author: z.object({ id: z.uuid(), name: z.string() }),
      at: z.iso.datetime(),
    })
    .nullable(),
  /** Latest per active service, the best first and disqualified ones last. */
  readiness: z.array(CardReadinessSchema),
});
export type LeadCard = z.infer<typeof LeadCardSchema>;

/** The score that places a lead on the Ready board: its best not disqualified, -1 with none. */
export function bestScore(card: Pick<LeadCard, "readiness">): number {
  return card.readiness.reduce((best, r) => (r.disqualified ? best : Math.max(best, r.score)), -1);
}

/** Whether a lead is on the Ready board: a person moved it there, or it is new and its best score reaches the cutoff. */
export function isReady(card: Pick<LeadCard, "status" | "readiness">, cutoff: number): boolean {
  return card.status === "ready" || (card.status === "new" && bestScore(card) >= cutoff);
}

export const LeadCardPageSchema = pageSchema(LeadCardSchema);
export type LeadCardPage = z.infer<typeof LeadCardPageSchema>;

/** The most pipelines the Ready filter takes. */
export const READY_FILTER_MAX = 50;

/** A pipeline id in the Ready filter. */
export const PipelineIdSchema = z.uuid();

const commaList = z.string().transform((s) => s.split(",").filter((part) => part !== ""));
const orNone = (list: string[] | undefined) => (list?.length ? list : undefined);

/** The score a new lead needs to be Ready when no cutoff is given. */
export const READY_CUTOFF_DEFAULT = 50;

/** The lowest best score that makes a new lead Ready, 0 to 100. */
export const ReadyCutoffSchema = z.coerce
  .number()
  .pipe(numberBetween(0, 100, { whole: true }))
  .default(READY_CUTOFF_DEFAULT);

/** The Ready board's search and filters, as they travel in a query string. */
export const ReadyQuerySchema = z.object({
  q: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().optional(),
  ),
  foundBy: commaList
    .pipe(z.array(PipelineIdSchema).max(READY_FILTER_MAX))
    .transform(orNone)
    .optional(),
  cutoff: ReadyCutoffSchema,
});
export type ReadyQuery = z.infer<typeof ReadyQuerySchema>;

/** The query-string params of a Ready query, with only the keys that are set and a cutoff other than the default. */
export function readyQueryParams(query: Partial<ReadyQuery>): Record<string, string> {
  return {
    ...(query.q && { q: query.q }),
    ...(query.foundBy?.length && { foundBy: query.foundBy.join(",") }),
    ...(query.cutoff !== undefined &&
      query.cutoff !== READY_CUTOFF_DEFAULT && { cutoff: String(query.cutoff) }),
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
