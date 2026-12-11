import { z } from "zod";
import { noNul } from "../accounts";
import { siteOf } from "../site";

const hasNul = (value: unknown): boolean => {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(hasNul);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(([key, v]) => key.includes("\u0000") || hasNul(v));
  }
  return false;
};

/** Any JSON value whose strings and keys hold no NUL. */
export const JsonValueSchema = z
  .json()
  .refine((value) => !hasNul(value), "must not contain NUL in any string or key");
export type JsonValue = z.infer<typeof JsonValueSchema>;

export const EntityTypeSchema = z.enum(["company", "contact", "lead", "draft"]);
export type EntityType = z.infer<typeof EntityTypeSchema>;

export const EntityRefSchema = z.object({ type: EntityTypeSchema, id: z.uuid() });
export type EntityRef = z.infer<typeof EntityRefSchema>;

export const FindingKindSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/, "must be lower-case dotted segments");

const CompanyDomainSchema = z
  .string()
  .max(253)
  .refine(
    (domain) => siteOf(domain) === domain,
    "must be a lower-case registrable domain, such as example.com",
  );

/** One cited value a step returns; the engine stores it as evidence. */
export const FindingSchema = z.object({
  kind: FindingKindSchema,
  value: JsonValueSchema,
  source: z.object({
    url: z.url({ protocol: /^https?$/ }).max(2048),
    quote: z.string().max(500).check(noNul).optional(),
  }),
  seenAt: z.iso.datetime({ offset: true }),
  subject: z
    .union([EntityRefSchema, z.object({ type: z.literal("company"), domain: CompanyDomainSchema })])
    .optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

/** A company a source step found, with the findings about it. */
export const NewEntitySchema = z.object({
  type: z.literal("company"),
  domain: CompanyDomainSchema,
  name: z.string().min(1).max(200).check(noNul).optional(),
  findings: z
    .array(
      FindingSchema.omit({ subject: true }).extend({
        subject: z.never("an entity's finding is about that entity and has no subject").optional(),
      }),
    )
    .max(200),
});
export type NewEntity = z.infer<typeof NewEntitySchema>;

/** What a step returns: its findings, the entities a source found, and what it cost. */
export const StepResultSchema = z.object({
  findings: z.array(FindingSchema).max(1000),
  entities: z.array(NewEntitySchema).max(1000).optional(),
  usage: z
    .object({
      inputTokens: z.number().int().min(0).optional(),
      outputTokens: z.number().int().min(0).optional(),
      seconds: z.number().min(0).optional(),
    })
    .optional(),
});
export type StepResult = z.infer<typeof StepResultSchema>;
