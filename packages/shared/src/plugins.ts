import { z } from "zod";
import { TenderSelectionSchema } from "./tenders";

export const SourceKindSchema = z.enum(["yc", "hn", "list", "ted", "uk_fts", "uk_cf", "manual"]);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const SourceConfigSchemas = {
  yc: z.object({}),
  hn: z.object({ mode: z.enum(["show_hn", "who_is_hiring"]) }),
  list: z.object({
    url: z.url(),
    format: z.enum(["markdown", "csv"]),
    columns: z.object({
      name: z.string().trim().min(1),
      domain: z.string().trim().min(1),
      country: z.string().trim().min(1).optional(),
      tags: z.string().trim().min(1).optional(),
      status: z.string().trim().min(1).optional(),
    }),
    extraColumns: z.array(z.string()).default([]),
    resolver: z.enum(["europeanremote"]).optional(),
  }),
  ted: TenderSelectionSchema.extend({
    countries: z
      .array(z.string().regex(/^[A-Z]{2}$/, "Countries are two capital letters, such as RO."))
      .min(1, "Pick at least one country.")
      .max(30, "At most 30 countries."),
  }),
  uk_fts: TenderSelectionSchema,
  uk_cf: TenderSelectionSchema,
  manual: z.strictObject({}),
};

export type SourceConfig<K extends SourceKind = SourceKind> = z.infer<
  (typeof SourceConfigSchemas)[K]
>;

export const FiltersSchema = z.object({
  maxTeamSize: z.number().int().nullable().default(50),
  regionsInclude: z.array(z.string()),
  regionsExclude: z.array(z.string()),
  maxAgeDays: z.number().int().nullable(),
  excludeStatuses: z.array(z.string()).default(["inactive", "acquired"]),
});
export type Filters = z.infer<typeof FiltersSchema>;
