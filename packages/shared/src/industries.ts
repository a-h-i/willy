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
