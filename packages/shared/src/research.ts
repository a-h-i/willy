import { z } from "zod";
import { truncate } from "./text";

export const MAX_BRIEF_SOURCES = 20;
export const MAX_BRIEF_CHARS = 20_000;
const MAX_TITLE = 300;
const MAX_CITED = 500;

export const BriefSourceSchema = z.object({
  n: z.number().int().min(1).max(MAX_BRIEF_SOURCES),
  url: z.url({ protocol: /^https?$/ }),
  title: z.string().max(MAX_TITLE),
  citedText: z.string().max(MAX_CITED),
});
export type BriefSource = z.infer<typeof BriefSourceSchema>;

export const ResearchUsageSchema = z.object({
  promptTokens: z.number().int(),
  completionTokens: z.number().int(),
  cachedTokens: z.number().int().optional(),
  serverToolUse: z.record(z.string(), z.number().int()),
});
export type ResearchUsage = z.infer<typeof ResearchUsageSchema>;

const LINK = /\[([^\]]*)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\s*\)/g;
const SENTENCE_END = /[.!?]\s|\n/g;

/** The sentence of `text` that holds the marker at `at`. */
function sentenceAround(text: string, at: number, length: number): string {
  let start = 0;
  for (const m of text.slice(0, at).matchAll(SENTENCE_END)) start = m.index + m[0].length;
  SENTENCE_END.lastIndex = 0;
  const rest = text.slice(at + length);
  const end = /[.!?](?=\s|$)|\n/.exec(rest);
  const stop = end ? at + length + end.index + (end[0] === "\n" ? 0 : 1) : text.length;
  return text.slice(start, stop).trim();
}

/** A markdown brief with its links turned into numbered `[wN]` citations and their sources, within the `research` result's limits. */
export function parseBrief(markdown: string): { text: string; sources: BriefSource[] } {
  const numbers = new Map<string, number>();
  const pending: { n: number; url: string; title: string }[] = [];
  const rewritten = markdown.replace(LINK, (_all, title: string, url: string) => {
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return title;
    let n = numbers.get(url);
    if (n === undefined) {
      if (numbers.size >= MAX_BRIEF_SOURCES) return title;
      n = numbers.size + 1;
      numbers.set(url, n);
      pending.push({ n, url, title });
    }
    return `[w${n}]`;
  });
  const text = truncate(rewritten, MAX_BRIEF_CHARS);
  const sources = pending
    .filter(({ n }) => text.includes(`[w${n}]`))
    .map(({ n, url, title }) => {
      const marker = `[w${n}]`;
      const at = rewritten.indexOf(marker);
      return {
        n,
        url,
        title: truncate(title, MAX_TITLE),
        citedText: truncate(sentenceAround(rewritten, at, marker.length), MAX_CITED),
      };
    });
  return { text, sources };
}
