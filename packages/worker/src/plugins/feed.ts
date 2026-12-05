import { type PostItem, PostItemSchema, truncate } from "@willy/shared";
import { decodeEntities, stripHtml } from "./html";

const MAX_TITLE = 300;
const MAX_AUTHOR = 120;
const MAX_TEXT = 500;
const MAX_LINK = 2000;
const MAX_DATE = 100;
/** Raw characters read per character kept, leaving room for the markup a field's text sits in. */
const RAW_FACTOR = 4;
const FEED_ROOTS = new Set(["rss", "feed", "rdf:RDF"]);

/** The name of the document's first element, skipping the prolog, comments and doctype. */
function rootName(xml: string): string | undefined {
  let at = 0;
  for (;;) {
    at = xml.indexOf("<", at);
    if (at < 0) return undefined;
    if (xml.startsWith("<?", at)) at = xml.indexOf("?>", at);
    else if (xml.startsWith("<!--", at)) at = xml.indexOf("-->", at);
    else if (xml.startsWith("<!", at)) at = xml.indexOf(">", at);
    else return /^<([A-Za-z_][\w.:-]*)/.exec(xml.slice(at, at + 100))?.[1];
    if (at < 0) return undefined;
  }
}

/** True when `<name` at `at` is a whole tag name. */
function opensAt(xml: string, at: number, name: string): boolean {
  const next = xml[at + name.length + 1];
  return (
    next === ">" || next === "/" || next === " " || next === "\t" || next === "\n" || next === "\r"
  );
}

/** The elements named `name` with their tags, in document order; an unclosed element ends the scan. */
function elements(xml: string, name: string): string[] {
  const out: string[] = [];
  const close = `</${name}>`;
  let from = 0;
  for (;;) {
    const start = xml.indexOf(`<${name}`, from);
    if (start < 0) return out;
    if (!opensAt(xml, start, name)) {
      from = start + 1;
      continue;
    }
    const tagEnd = xml.indexOf(">", start);
    if (tagEnd < 0) return out;
    if (xml[tagEnd - 1] === "/") {
      out.push(xml.slice(start, tagEnd + 1));
      from = tagEnd + 1;
      continue;
    }
    const end = xml.indexOf(close, tagEnd);
    if (end < 0) return out;
    out.push(xml.slice(start, end + close.length));
    from = end + close.length;
  }
}

/** The raw content of the first element named `name`, if any. */
function inner(block: string, name: string): string | undefined {
  const el = elements(block, name)[0];
  if (!el || el.endsWith("/>")) return undefined;
  return el.slice(el.indexOf(">") + 1, el.length - name.length - 3);
}

/** An attribute of a start tag, entity-decoded. */
function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? "") : undefined;
}

const escapeMarkup = (data: string) =>
  data.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** CDATA sections as escaped text; a section the cut left open runs to the end. */
function unwrapCdata(raw: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = raw.indexOf("<![CDATA[", from);
    if (open < 0) return out + raw.slice(from);
    const close = raw.indexOf("]]>", open + 9);
    out += raw.slice(from, open) + escapeMarkup(raw.slice(open + 9, close < 0 ? undefined : close));
    if (close < 0) return out;
    from = close + 3;
  }
}

/** Element text cut to `max`: the raw content is cut to `RAW_FACTOR × max` first, then CDATA unwrapped, entities decoded, markup stripped and whitespace collapsed. */
function textOf(raw: string | undefined, max: number): string {
  if (!raw) return "";
  const cut = unwrapCdata(truncate(raw, RAW_FACTOR * max));
  return truncate(stripHtml(decodeEntities(cut)), max);
}

/** An absolute http(s) URL, resolved against the feed's own URL. */
function absolute(href: string, base: string | undefined): string | undefined {
  try {
    const url = new URL(href.trim(), base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** An RSS or Atom date as an ISO timestamp, when it reads as one. */
function isoDate(raw: string | undefined): string | undefined {
  const text = textOf(raw, MAX_DATE);
  if (!text) return undefined;
  const at = new Date(text);
  const year = at.getUTCFullYear();
  return Number.isNaN(at.getTime()) || year < 1 || year > 9999 ? undefined : at.toISOString();
}

/** The name in an RSS `author` of the form `mail@host (Name)`, else the whole text. */
function rssAuthor(raw: string | undefined): string {
  const text = textOf(raw, MAX_AUTHOR);
  return /\(([^()]+)\)\s*$/.exec(text)?.[1]?.trim() ?? text;
}

/** An Atom entry's page: its `alternate` link, else its first link without a rel. */
function atomLink(entry: string): string | undefined {
  const links = elements(entry, "link").map((l) => l.slice(0, l.indexOf(">") + 1));
  const alternate =
    links.find((l) => attr(l, "rel") === "alternate") ?? links.find((l) => !attr(l, "rel"));
  return alternate ? attr(alternate, "href") : undefined;
}

interface RawItem {
  link: string | undefined;
  title: string;
  author: string;
  text: string;
  publishedAt: string | undefined;
}

function rssItem(item: string): RawItem {
  const content = textOf(inner(item, "content:encoded"), MAX_TEXT);
  return {
    link: textOf(inner(item, "link"), MAX_LINK),
    title: textOf(inner(item, "title"), MAX_TITLE),
    author: textOf(inner(item, "dc:creator"), MAX_AUTHOR) || rssAuthor(inner(item, "author")),
    text: textOf(inner(item, "description"), MAX_TEXT) || content,
    publishedAt: isoDate(inner(item, "pubDate")) ?? isoDate(inner(item, "dc:date")),
  };
}

function atomEntry(entry: string): RawItem {
  return {
    link: atomLink(entry),
    title: textOf(inner(entry, "title"), MAX_TITLE),
    author: textOf(inner(inner(entry, "author") ?? "", "name"), MAX_AUTHOR),
    text: textOf(inner(entry, "summary"), MAX_TEXT) || textOf(inner(entry, "content"), MAX_TEXT),
    publishedAt: isoDate(inner(entry, "published")) ?? isoDate(inner(entry, "updated")),
  };
}

export interface RssChannel {
  title: string;
  link?: string;
  generator?: string;
  items: { link?: string; guid?: string; title: string; description: string; pubDate?: string }[];
}

const MAX_CHANNEL_DESCRIPTION = 20_000;

/** The text of the first `<link>` element with content in a channel header. */
function channelLink(head: string): string | undefined {
  const el = elements(head, "link").find((l) => !l.endsWith("/>"));
  return el
    ? textOf(el.slice(el.indexOf(">") + 1, -"</link>".length), MAX_LINK) || undefined
    : undefined;
}

/** An RSS channel's title, link, generator and up to `maxItems` items with their descriptions as text up to 20 000 characters; nothing when the root is not `rss`. */
export function rssChannel(xml: string, maxItems: number): RssChannel | undefined {
  if (rootName(xml) !== "rss") return undefined;
  const firstItem = xml.search(/<item[\s>]/);
  const head = firstItem < 0 ? xml : xml.slice(0, firstItem);
  const generator = textOf(inner(head, "generator"), MAX_TITLE);
  const link = channelLink(head);
  return {
    title: textOf(inner(head, "title"), MAX_TITLE),
    ...(link ? { link } : {}),
    ...(generator ? { generator } : {}),
    items: elements(xml, "item")
      .slice(0, maxItems)
      .map((item) => ({
        link: textOf(inner(item, "link"), MAX_LINK) || undefined,
        guid: textOf(inner(item, "guid"), MAX_LINK) || undefined,
        title: textOf(inner(item, "title"), MAX_TITLE),
        description: textOf(inner(item, "description"), MAX_CHANNEL_DESCRIPTION),
        pubDate: textOf(inner(item, "pubDate"), MAX_DATE) || undefined,
      })),
  };
}

/** The items of an RSS or Atom feed in document order, each cut to `PostItemSchema`; nothing for a document that is not a feed or an item without an http(s) link. */
export function parseFeed(xml: string, base?: string): PostItem[] {
  const root = rootName(xml);
  if (!root || !FEED_ROOTS.has(root)) return [];
  const raw =
    root === "feed" ? elements(xml, "entry").map(atomEntry) : elements(xml, "item").map(rssItem);
  return raw.flatMap((r) => {
    const url = r.link ? absolute(r.link, base) : undefined;
    if (!url) return [];
    const parsed = PostItemSchema.safeParse({
      url,
      title: truncate(r.title, MAX_TITLE),
      ...(r.author ? { author: truncate(r.author, MAX_AUTHOR) } : {}),
      text: truncate(r.text, MAX_TEXT),
      ...(r.publishedAt ? { publishedAt: r.publishedAt } : {}),
      platform: "blog",
      companyFeed: true,
    });
    return parsed.success ? [parsed.data] : [];
  });
}
