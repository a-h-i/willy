export interface Link {
  url: string;
  text: string;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export const decodeEntities = (text: string) =>
  text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e.startsWith("#")) {
      const code =
        e[1]?.toLowerCase() === "x" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

/** Plain text of an HTML fragment, decoding entities first so escaped markup is stripped too. */
export const stripHtml = (html: string) =>
  decodeEntities(decodeEntities(html).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

/** Absolute http(s) links of a page, with their visible text. */
export function extractLinks(html: string, baseUrl: string): Link[] {
  const links: Link[] = [];
  for (const m of html.matchAll(
    /<a\s[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi,
  )) {
    try {
      const url = new URL(decodeEntities(m[1] ?? m[2] ?? ""), baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      url.hash = "";
      links.push({ url: url.href, text: stripHtml(m[3] ?? "") });
    } catch {}
  }
  return links;
}

const FEED_TYPES = /^application\/(rss|atom)\+xml$/i;

/** Absolute http(s) URLs of a page's `<link rel="alternate">` tags of type RSS or Atom, in page order. */
export function extractFeedLinks(html: string, baseUrl: string): string[] {
  const feeds: string[] = [];
  for (const m of html.matchAll(/<link\s[^>]*>/gi)) {
    const tag = m[0];
    const attr = (name: string) => {
      const a = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(
        tag,
      );
      return a ? decodeEntities(a[1] ?? a[2] ?? a[3] ?? "").trim() : undefined;
    };
    const rel = attr("rel")?.toLowerCase().split(/\s+/) ?? [];
    if (!rel.includes("alternate") || !FEED_TYPES.test(attr("type") ?? "")) continue;
    try {
      const url = new URL(attr("href") ?? "", baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      url.hash = "";
      feeds.push(url.href);
    } catch {}
  }
  return feeds;
}
