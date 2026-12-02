import { z } from "zod";
import { numberBetween } from "./numbers";
import { RuleSchema } from "./rules";

export const RuleListSchema = z
  .array(RuleSchema)
  .max(50)
  .default([])
  .refine((rules) => new Set(rules.map((r) => r.id)).size === rules.length, {
    message: "duplicate rule id",
  });

const llmThreshold = numberBetween(0, 1000, { whole: true });

export const ServiceSlugSchema = z.string().regex(/^[a-z0-9-]{2,60}$/);

export const ServiceSchema = z.object({
  slug: ServiceSlugSchema,
  name: z.string().trim().min(1).max(120),
  pitch: z.string().max(4000),
  priceNotes: z.string().max(2000),
  targetSignals: z.array(z.string()).max(50),
  disqualifiers: z.array(z.string()).max(50),
  priorityWeight: numberBetween(0, 1),
  active: z.boolean(),
  rules: RuleListSchema,
  llmThreshold: llmThreshold.default(25),
});
export type Service = z.infer<typeof ServiceSchema>;

export const RulePreviewRequestSchema = z.object({
  rules: RuleListSchema,
  llmThreshold,
  companyId: z.uuid(),
});
export type RulePreviewRequest = z.infer<typeof RulePreviewRequestSchema>;

export const ServicesBundleSchema = z
  .object({
    kind: z.literal("willy.services"),
    version: z.union([z.literal(1), z.literal(2)]),
    exportedAt: z.iso.datetime({ offset: true }),
    services: z.array(ServiceSchema),
  })
  .refine((b) => new Set(b.services.map((s) => s.slug)).size === b.services.length, {
    message: "duplicate service slug",
    path: ["services"],
  });
export type ServicesBundle = z.infer<typeof ServicesBundleSchema>;
