import { z } from "zod";
import { ContactRoleSchema } from "./contacts";
import { pageSchema } from "./pagination";

/** The most bytes a draft's channels take as UTF-8 JSON. */
export const DRAFT_CHANNELS_MAX_BYTES = 65536;

/** A draft's text per channel, plain text; any may be empty. */
export const DraftChannelsSchema = z.object({
  email: z.object({ subject: z.string(), body: z.string() }),
  linkedinNote: z.string(),
  linkedinFollowup: z.string(),
});
export type DraftChannels = z.infer<typeof DraftChannelsSchema>;

/** Channels a save sends: a channel left out is kept, `null` or `""` clears it. */
export const DraftChannelsPatchSchema = z.strictObject({
  email: z
    .strictObject({
      subject: z.string().nullable().optional(),
      body: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  linkedinNote: z.string().nullable().optional(),
  linkedinFollowup: z.string().nullable().optional(),
});
export type DraftChannelsPatch = z.infer<typeof DraftChannelsPatchSchema>;

/** The UTF-8 bytes of the channels as JSON. */
export const draftChannelsBytes = (channels: DraftChannels) =>
  new TextEncoder().encode(JSON.stringify(channels)).length;

/** The whitespace-separated words of an email body. */
export const emailWordCount = (body: string) => body.split(/\s+/).filter(Boolean).length;

export const DraftViewSchema = z.object({
  id: z.uuid(),
  seq: z.number().int(),
  service: z.object({ slug: z.string(), name: z.string() }),
  roleKind: ContactRoleSchema,
  contact: z.object({ id: z.uuid(), name: z.string(), roleKinds: z.array(ContactRoleSchema) }),
  channels: DraftChannelsSchema,
  emailWords: z.number().int(),
  author: z.object({ id: z.uuid(), name: z.string() }),
  via: z.string(),
  model: z.string().nullable(),
  fit: z.object({ id: z.uuid(), score: z.number().int(), at: z.string() }).nullable(),
  createdAt: z.string(),
  supersededAt: z.string().nullable(),
  basedOnId: z.uuid().nullable(),
});
export type DraftView = z.infer<typeof DraftViewSchema>;

/** One draft save for a slot (lead × role × service); without `contactId` the addressee is the current version's, else the proposed one. */
export const DraftSaveSchema = z.object({
  serviceSlug: z.string().min(1),
  roleKind: ContactRoleSchema,
  contactId: z.uuid().optional(),
  channels: DraftChannelsPatchSchema,
  model: z.string().trim().min(1).max(100).optional(),
});
export type DraftSave = z.infer<typeof DraftSaveSchema>;

/** A draft save from the web, which always names the addressee. */
export const DraftSaveRequestSchema = DraftSaveSchema.extend({ contactId: z.uuid() });

export const DraftSaveResultSchema = z.object({
  draft: DraftViewSchema,
  supersededId: z.uuid().nullable(),
  unchanged: z.boolean(),
});
export type DraftSaveResult = z.infer<typeof DraftSaveResultSchema>;

export const DraftVersionsSchema = pageSchema(DraftViewSchema);
export type DraftVersions = z.infer<typeof DraftVersionsSchema>;

export const OutdatedReasonSchema = z.enum([
  "newer_fit",
  "fit_arrived",
  "who_we_are_changed",
  "profile_changed",
  "profile_removed",
  "profile_linked",
  "contact_changed",
  "contact_hidden",
]);
export type OutdatedReason = z.infer<typeof OutdatedReasonSchema>;

/** Where a slot stands: nothing written, a current version, or a current version written before something changed. */
export const SlotStateSchema = z.enum(["missing", "current", "outdated"]);
export type SlotState = z.infer<typeof SlotStateSchema>;

export const SlotViewSchema = z.object({
  service: z.object({
    slug: z.string(),
    name: z.string(),
    fitScore: z.number().int().nullable(),
    passing: z.boolean(),
  }),
  roleKind: ContactRoleSchema,
  addressee: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  state: SlotStateSchema,
  outdated: z.array(OutdatedReasonSchema),
  current: DraftViewSchema.nullable(),
  versions: z.number().int(),
});
export type SlotView = z.infer<typeof SlotViewSchema>;

export const LeadSlotsSchema = z.object({
  suggested: z.array(SlotViewSchema),
  noLongerSuggested: z.array(SlotViewSchema),
});
export type LeadSlots = z.infer<typeof LeadSlotsSchema>;
