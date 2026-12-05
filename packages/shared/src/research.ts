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

const LINK = /[[【]([^\]]*)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\s*\)/g;
const CITE_OPEN = "\uE000";
const CITE_CLOSE = "\uE001";
const CITE_MARKS = /[\uE000\uE001]/g;
const LINK_OR_CITE = new RegExp(`${LINK.source}|${CITE_OPEN}(\\d+)${CITE_CLOSE}`, "g");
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

const UrlCitationSchema = z.object({
  type: z.literal("url_citation"),
  url_citation: z
    .object({
      url: z.string(),
      title: z.string().catch(""),
      start_index: z.number().int().min(0),
      end_index: z.number().int().min(0),
    })
    .refine((c) => c.start_index <= c.end_index),
});

const isWebUrl = (url: string) => /^https?:\/\//i.test(url) && URL.canParse(url);

/** The markdown with a placeholder for each valid `url_citation` annotation at its span's end (or after the link it ends inside), and the cited pages by placeholder. */
function placeCitations(
  markdown: string,
  annotations: readonly unknown[],
): { marked: string; cited: { url: string; title: string }[] } {
  const offsets: number[] = [];
  let unit = 0;
  for (const ch of markdown) {
    offsets.push(unit);
    unit += ch.length;
  }
  offsets.push(unit);
  const links = [...markdown.matchAll(LINK)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
  const outsideLinks = (offset: number) =>
    links.find(({ start, end }) => start < offset && offset < end)?.end ?? offset;
  const cited: { url: string; title: string }[] = [];
  const at = new Map<number, { id: number; url: string }[]>();
  for (const annotation of annotations) {
    const parsed = UrlCitationSchema.safeParse(annotation);
    if (!parsed.success || !isWebUrl(parsed.data.url_citation.url)) continue;
    const { url, title, end_index } = parsed.data.url_citation;
    const offset = outsideLinks(
      offsets[Math.min(end_index, offsets.length - 1)] ?? markdown.length,
    );
    const here = at.get(offset) ?? [];
    if (here.some((c) => c.url === url)) continue;
    here.push({ id: cited.length, url });
    at.set(offset, here);
    cited.push({ url, title });
  }
  let marked = "";
  let from = 0;
  for (const offset of [...at.keys()].sort((a, b) => a - b)) {
    marked += markdown.slice(from, offset).replace(CITE_MARKS, "");
    for (const { id } of at.get(offset) ?? []) marked += `${CITE_OPEN}${id}${CITE_CLOSE}`;
    from = offset;
  }
  marked += markdown.slice(from).replace(CITE_MARKS, "");
  return { marked, cited };
}

/** A markdown brief with its links and `url_citation` annotations turned into numbered `[wN]` citations and their sources, within the `research` result's limits. */
export function parseBrief(
  markdown: string,
  annotations: readonly unknown[] = [],
): { text: string; sources: BriefSource[] } {
  const { marked, cited } = placeCitations(markdown, annotations);
  const numbers = new Map<string, number>();
  const pending: { n: number; url: string; title: string }[] = [];
  const cite = (url: string, title: string, fallback: string) => {
    let n = numbers.get(url);
    if (n === undefined) {
      if (numbers.size >= MAX_BRIEF_SOURCES) return fallback;
      n = numbers.size + 1;
      numbers.set(url, n);
      pending.push({ n, url, title });
    }
    return `[w${n}]`;
  };
  const rewritten = marked.replace(
    LINK_OR_CITE,
    (_all, title: string | undefined, url: string | undefined, id: string | undefined) => {
      if (id !== undefined) {
        const page = cited[Number(id)];
        return page ? cite(page.url, page.title, "") : "";
      }
      if (title === undefined || url === undefined || !isWebUrl(url)) return title ?? "";
      return cite(url, title, title);
    },
  );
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
