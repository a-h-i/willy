import { z } from "zod";
import { pageSchema } from "./pagination";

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

/** A Manual add refused because the Manual pipeline did not finish it in the request, and why. */
export const ManualPipelineRefusalSchema = z.object({
  error: z.literal("manual_pipeline"),
  reason: z.string(),
});

/** What came of one entry of a batch added by hand. */
export const ManualBatchEntrySchema = z.object({
  input: z.string(),
  domain: z.string().nullable(),
  /** `addable` only in a dry run: the domain would be added. */
  outcome: z.enum(["added", "addable", ...ManualRefusalCodeSchema.options, "invalid"]),
  message: z.string().nullable(),
  companyId: z.uuid().nullable(),
});
export type ManualBatchEntry = z.infer<typeof ManualBatchEntrySchema>;

export const ManualBatchResultSchema = z.object({
  results: z.array(ManualBatchEntrySchema),
  duplicates: z.number().int(),
});
export type ManualBatchResult = z.infer<typeof ManualBatchResultSchema>;

export const BlocklistSchema = z.object({
  domains: z.array(z.string().trim().toLowerCase().min(1).max(253)).max(10_000),
});
export type Blocklist = z.infer<typeof BlocklistSchema>;

export const CompanyRowSchema = z.object({
  id: z.uuid(),
  domain: z.string(),
  name: z.string(),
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
  /** The pipelines that found the company, the first finder first. */
  foundBy: z.array(
    z.object({
      pipelineId: z.uuid(),
      name: z.string(),
      sourceUrl: z.string(),
      firstSeenAt: z.iso.datetime(),
    }),
  ),
});
export type CompanyDetail = z.infer<typeof CompanyDetailSchema>;
