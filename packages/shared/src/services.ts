import { z } from "zod";
import { numberBetween } from "./numbers";
import { RuleSchema, StrictRuleSchema } from "./rules";

const ruleList = <R extends z.ZodType<{ id: string }>>(rule: R) =>
  z
    .array(rule)
    .max(50)
    .refine((rules) => new Set(rules.map((r) => r.id)).size === rules.length, {
      message: "duplicate rule id",
    });

const RuleListBase = ruleList(RuleSchema);

/** A rule list that refuses unknown keys inside each rule, for agent input. */
export const StrictRuleListSchema = ruleList(StrictRuleSchema);

export const RuleListSchema = RuleListBase.default([]);

export const TAG_MAX_LENGTH = 200;
/** The most target signals or disqualifiers a service lists. */
export const TAG_LIST_MAX = 50;

const TagListSchema = z
  .array(z.string().trim().min(1).max(TAG_MAX_LENGTH))
  .max(TAG_LIST_MAX)
  .refine((tags) => new Set(tags).size === tags.length, { message: "Items must be different" });

const llmThreshold = numberBetween(0, 1000, { whole: true });

export const ServiceSlugSchema = z.string().regex(/^[a-z0-9-]{2,60}$/);

export const ServiceSchema = z.object({
  slug: ServiceSlugSchema,
  name: z.string().trim().min(1).max(120),
  pitch: z.string().max(4000),
  priceNotes: z.string().max(2000),
  targetSignals: TagListSchema,
  disqualifiers: TagListSchema,
  priorityWeight: numberBetween(0, 1),
  active: z.boolean(),
  rules: RuleListSchema,
  llmThreshold: llmThreshold.default(25),
});
export type Service = z.infer<typeof ServiceSchema>;

/** The fields a fit reads from a service; they never change once it has been active. */
export const FROZEN_SERVICE_FIELDS = ["name", "pitch", "targetSignals", "disqualifiers"] as const;
export type FrozenServiceField = (typeof FROZEN_SERVICE_FIELDS)[number];

/** A service as the API returns it: `activatedAt` is when it was first active, null for an unactivated service; `updatedBy` is null for a change before who was recorded. */
export const ServiceViewSchema = ServiceSchema.extend({
  activatedAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
  updatedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  updatedVia: z.string().nullable(),
  profiles: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type ServiceView = z.infer<typeof ServiceViewSchema>;

/** A new service; it starts unactivated. */
export const ServiceCreateSchema = ServiceSchema.omit({ active: true });
export type ServiceCreate = z.infer<typeof ServiceCreateSchema>;

/** Any of a service's fields but its slug and active flag, with the `updatedAt` the edit was made from; only the fields sent are validated and changed. */
export const ServicePatchSchema = ServiceSchema.omit({
  slug: true,
  active: true,
  rules: true,
  llmThreshold: true,
})
  .extend({ rules: RuleListBase, llmThreshold })
  .partial()
  .extend({ basedOn: z.iso.datetime() })
  .strict();
export type ServicePatch = z.infer<typeof ServicePatchSchema>;
export type ServiceFieldPatch = Omit<ServicePatch, "basedOn">;

export const ServiceStateSchema = z.enum(["active", "inactive", "deleted"]);
export type ServiceState = z.infer<typeof ServiceStateSchema>;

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
