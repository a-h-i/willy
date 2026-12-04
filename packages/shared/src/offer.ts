import { z } from "zod";
import { ContactRoleSchema } from "./contacts";
import { COUNTRY_CODES, countryCode } from "./countries";
import { ServiceSlugSchema } from "./services";

export const WHO_WE_ARE_MAX = 4000;

export const WhoWeAreTextSchema = z.string().max(WHO_WE_ARE_MAX);

const UpdatedBySchema = z.object({ id: z.string(), name: z.string() }).nullable();

/** The team's description of itself, with who changed it last, when and through what. */
export const WhoWeAreViewSchema = z.object({
  text: z.string(),
  updatedAt: z.iso.datetime(),
  updatedBy: UpdatedBySchema,
  updatedVia: z.string().nullable(),
});
export type WhoWeAreView = z.infer<typeof WhoWeAreViewSchema>;

/** A Who we are save: `basedOn` is the `updatedAt` it was read at, null for the first write. */
export const WhoWeAreSaveSchema = z.object({
  text: WhoWeAreTextSchema,
  basedOn: z.iso.datetime().nullable(),
});

const words = (max: number, each: number) =>
  z
    .array(z.string().trim().min(1).max(each))
    .max(max)
    .refine((list) => new Set(list).size === list.length, { message: "Items must be different" });

const CountryCodeSchema = z
  .string()
  .refine((code) => countryCode(code) === code, { message: "Not an ISO 3166 country code" });

const ProfileFieldsObject = z.object({
  name: z.string().trim().min(1).max(80),
  sizeMin: z.number().int().min(1).nullable(),
  sizeMax: z.number().int().min(1).nullable(),
  regions: z.array(CountryCodeSchema).max(COUNTRY_CODES.length),
  stages: words(10, 80),
  industries: words(10, 80),
  roleKinds: z.array(ContactRoleSchema).max(ContactRoleSchema.options.length),
  titles: words(20, 60),
  pains: words(10, 200),
  triggers: words(10, 200),
  serviceSlugs: z.array(ServiceSlugSchema).max(50),
});

/** True when both sizes are set and the maximum is below the minimum. */
export const sizesInverted = (p: { sizeMin?: number | null; sizeMax?: number | null }) =>
  p.sizeMin != null && p.sizeMax != null && p.sizeMax < p.sizeMin;

const sizeOrder = {
  message: "Must be at least the minimum size",
  path: ["sizeMax"],
};

/** A customer profile's fields; `serviceSlugs` are the services it buys. */
export const CustomerProfileFieldsSchema = ProfileFieldsObject.refine(
  (p) => !sizesInverted(p),
  sizeOrder,
);
export type CustomerProfileFields = z.infer<typeof CustomerProfileFieldsSchema>;

/** The fields an edit sends, with the `updatedAt` it was made from; `serviceSlugs`, when sent, is the full list. */
export const CustomerProfilePatchSchema = ProfileFieldsObject.partial()
  .extend({ basedOn: z.iso.datetime() })
  .strict()
  .refine((p) => !sizesInverted(p), sizeOrder);
export type CustomerProfilePatch = z.infer<typeof CustomerProfilePatchSchema>;
export type CustomerProfileFieldPatch = Omit<CustomerProfilePatch, "basedOn">;

/** A customer profile as the API returns it, its services named. */
export const CustomerProfileViewSchema = ProfileFieldsObject.omit({ serviceSlugs: true }).extend({
  id: z.string(),
  services: z.array(z.object({ slug: z.string(), name: z.string() })),
  updatedAt: z.iso.datetime(),
  updatedBy: UpdatedBySchema,
  updatedVia: z.string().nullable(),
});
export type CustomerProfileView = z.infer<typeof CustomerProfileViewSchema>;
