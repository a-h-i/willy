import { z } from "zod";
import { noNul } from "./accounts";
import { TransitionSchema } from "./lifecycle";
import { pageSchema } from "./pagination";

export const MAX_ATTACHMENT_BYTES = 52_428_800;
export const MAX_ENTRY_ATTACHMENTS = 20;
export const ENTRY_TEXT_MAX = 10_000;
const ATTACHMENT_STRING_MAX = 255;
const OCTET_STREAM = "application/octet-stream";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
const INLINE_TYPES = new Map([
  ["application/pdf", "application/pdf"],
  ["text/plain", "text/plain; charset=utf-8"],
  ["audio/mpeg", "audio/mpeg"],
  ["audio/mp4", "audio/mp4"],
  ["audio/ogg", "audio/ogg"],
  ["video/mp4", "video/mp4"],
  ["video/webm", "video/webm"],
]);

export interface AttachmentPresentation {
  preview: "image" | null;
  inline: boolean;
  servedType: string;
}

/** How a file of the declared type is previewed and served; unknown or active types go out as octet-stream attachments. */
export function presentAttachment(contentType: string): AttachmentPresentation {
  const type = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (IMAGE_TYPES.has(type)) return { preview: "image", inline: true, servedType: type };
  const inline = INLINE_TYPES.get(type);
  if (inline) return { preview: null, inline: true, servedType: inline };
  return { preview: null, inline: false, servedType: OCTET_STREAM };
}

export const AttachmentSchema = z.object({
  id: z.uuid(),
  entryId: z.uuid().nullable(),
  filename: z.string(),
  contentType: z.string(),
  size: z.int(),
  createdAt: z.iso.datetime(),
  preview: z.literal("image").nullable(),
  inline: z.boolean(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const EntrySchema = z.object({
  id: z.uuid(),
  text: z.string(),
  author: z.object({ id: z.uuid(), name: z.string() }),
  createdAt: z.iso.datetime(),
  attachments: z.array(AttachmentSchema),
});
export type Entry = z.infer<typeof EntrySchema>;

/** True when the string holds a C0 control character or DEL. */
const hasControlCharacter = (s: string) =>
  [...s].some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });

export const NewAttachmentSchema = z.strictObject({
  filename: z
    .string()
    .trim()
    .min(1)
    .max(ATTACHMENT_STRING_MAX)
    .refine((s) => !hasControlCharacter(s), "must not contain control characters"),
  contentType: z
    .string()
    .trim()
    .max(ATTACHMENT_STRING_MAX)
    .check(noNul)
    .transform((s) => (s === "" ? OCTET_STREAM : s)),
  size: z.int().min(1).max(MAX_ATTACHMENT_BYTES),
});
export type NewAttachment = z.infer<typeof NewAttachmentSchema>;

export const UploadSchema = z.object({
  id: z.uuid(),
  uploadUrl: z.string(),
  expiresAt: z.iso.datetime(),
});
export type Upload = z.infer<typeof UploadSchema>;

export const NewEntrySchema = z
  .strictObject({
    text: z.string().trim().max(ENTRY_TEXT_MAX).check(noNul).default(""),
    attachmentIds: z
      .array(z.uuid().toLowerCase())
      .max(MAX_ENTRY_ATTACHMENTS)
      .refine((ids) => new Set(ids).size === ids.length, "must not repeat an id")
      .default([]),
  })
  .refine((e) => e.text !== "" || e.attachmentIds.length > 0, {
    path: ["text"],
    message: "entry_empty",
  });
export type NewEntry = z.infer<typeof NewEntrySchema>;

export const AttachmentPageSchema = pageSchema(AttachmentSchema).extend({ total: z.int() });
export type AttachmentPage = z.infer<typeof AttachmentPageSchema>;

export const LogItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("entry"), at: z.iso.datetime(), entry: EntrySchema }),
  z.object({ kind: z.literal("status"), at: z.iso.datetime(), transition: TransitionSchema }),
]);
export type LogItem = z.infer<typeof LogItemSchema>;

export const LogPageSchema = pageSchema(LogItemSchema).extend({ entryCount: z.int() });
export type LogPage = z.infer<typeof LogPageSchema>;
