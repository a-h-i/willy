import { z } from "zod";
import { truncate } from "./text";

/** Where a company keyword came from. */
export const KeywordOriginSchema = z.enum([
  "site_meta",
  "facts_model",
  "wikidata",
  "tender",
  "source_tag",
]);
export type KeywordOrigin = z.infer<typeof KeywordOriginSchema>;

/** How much a keyword of each origin counts when it is matched. */
export const KEYWORD_WEIGHTS: Record<KeywordOrigin, number> = {
  facts_model: 1.0,
  wikidata: 1.0,
  tender: 0.8,
  site_meta: 0.7,
  source_tag: 0.6,
};

/** Keywords a company keeps, the highest weights first. */
export const MAX_KEYWORDS = 30;

const MAX_KEYWORD_CHARS = 80;

/** The keyword a raw text becomes: trimmed, whitespace collapsed, cut to 80; null under 2 characters. */
export function keywordText(raw: string): string | null {
  const text = truncate(raw.replace(/\s+/g, " ").trim(), MAX_KEYWORD_CHARS).trimEnd();
  return [...text].length < 2 ? null : text;
}

/** The lowest weighted similarity at which an anchor becomes a company's industry tag. */
export const INDUSTRY_THRESHOLD = 0.42;

/** Industry tags a company carries at most. */
export const MAX_INDUSTRIES = 3;

/** What a user writes for an industry anchor. */
export const AnchorInputSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1, "Label is required")
    .max(60, "Label must be at most 60 characters"),
  description: z
    .string()
    .trim()
    .min(1, "Description is required")
    .max(300, "Description must be at most 300 characters"),
});
export type AnchorInput = z.infer<typeof AnchorInputSchema>;

/** Joins an anchor's label and description into the text that is embedded. */
export const ANCHOR_TEXT_SEPARATOR = " — ";

/** The text an anchor is embedded as, at most 363 characters. */
export function anchorText(a: AnchorInput): string {
  return `${a.label}${ANCHOR_TEXT_SEPARATOR}${a.description}`;
}

/** An industry anchor with the number of companies tagged with it. */
export const IndustryAnchorViewSchema = z.object({
  id: z.uuid(),
  key: z.string(),
  label: z.string(),
  description: z.string(),
  archivedAt: z.iso.datetime().nullable(),
  companies: z.number().int(),
});
export type IndustryAnchorView = z.infer<typeof IndustryAnchorViewSchema>;

/** Queued embed jobs and the live worker sessions offering the embedding model. */
export const EmbedStatusSchema = z.object({
  queuedEmbeds: z.number().int(),
  offeredBy: z.number().int(),
});
export type EmbedStatus = z.infer<typeof EmbedStatusSchema>;

/** The refusal to archive an anchor that service rules still name. */
export const AnchorInUseSchema = z.object({
  error: z.literal("anchor_in_use"),
  rules: z.array(z.object({ service: z.string(), rule: z.string() })),
});
export type AnchorInUse = z.infer<typeof AnchorInUseSchema>;
