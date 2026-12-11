import type { Finding, FindingMap, JsonValue } from "@willy/shared/engine";

type Resolved = { found: true; value: unknown } | { found: false };

/** Follows an RFC 6901 JSON Pointer into a value. */
function resolve(root: unknown, pointer: string): Resolved {
  let node = root;
  if (pointer === "") return { found: true, value: node };
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= node.length) return { found: false };
      node = node[Number(key)];
    } else if (node !== null && typeof node === "object" && Object.hasOwn(node, key)) {
      node = (node as Record<string, unknown>)[key];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: node };
}

/** A url as a comparison key: no scheme, leading `www.`, fragment or trailing slash, host in lower case; an unparsable one as it is. */
export function normalizedUrl(url: string): string {
  try {
    const { host, pathname, search } = new URL(url);
    return `${host.replace(/^www\./, "")}${pathname.replace(/\/$/, "")}${search}`;
  } catch {
    return url;
  }
}

const count = (text: string, char: string) => text.split(char).length - 1;

/** A url found in running text without the punctuation, markup and unbalanced closing bracket after it. */
function trimmedUrl(found: string): string {
  let url = found;
  for (;;) {
    const bare = url.replace(/[.,;:!?*|]+$/, "");
    const closer = bare.at(-1);
    const opener = closer === ")" ? "(" : closer === "]" ? "[" : undefined;
    const unbalanced = opener !== undefined && count(bare, closer as string) > count(bare, opener);
    const next = unbalanced ? bare.slice(0, -1) : bare;
    if (next === url) return url;
    url = next;
  }
}

/** The urls in a text, each as a key. */
function urlKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const [found] of text.matchAll(/https?:\/\/[^\s<>"`]+/gi)) {
    keys.add(normalizedUrl(trimmedUrl(found)));
  }
  return keys;
}

const QUOTES: Record<string, string> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201C": '"',
  "\u201D": '"',
  "\u2013": "-",
  "\u2014": "-",
};

const collapse = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201C\u201D\u2013\u2014]/g, (c) => QUOTES[c] ?? c)
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** The text a model was given, and the search sources it came from when the call searched first. */
export interface Given {
  text: string;
  sources?: readonly { url: string }[];
}

const LINK = /\[([^\]]*)\]\(([^)\s]+)\)/g;

/** `value` with every markdown link in its strings to a url in `removed` replaced by the link's text. */
function unlinked(value: unknown, removed: Set<string>): unknown {
  if (typeof value === "string") {
    return value.replace(LINK, (link, text: string, url: string) =>
      removed.has(normalizedUrl(url)) ? text : link,
    );
  }
  if (Array.isArray(value)) return value.map((v) => unlinked(v, removed));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unlinked(v, removed)]));
  }
  return value;
}

/** `item` with the entries of its array at `pointer` whose url is not in `holds` removed, and its links to them; undefined when none is left or the pointer is not such an array. */
function keptCitations(item: unknown, pointer: string, holds: (url: string) => boolean): unknown {
  const at = resolve(item, pointer);
  if (!at.found || !Array.isArray(at.value)) return undefined;
  const removed = new Set<string>();
  const kept = at.value.filter((entry) => {
    const url = resolve(entry, "/url");
    const ok = url.found && typeof url.value === "string" && holds(url.value);
    if (!ok && url.found && typeof url.value === "string") removed.add(normalizedUrl(url.value));
    return ok;
  });
  if (kept.length === 0) return undefined;
  const copy = unlinked(item, removed);
  const keys = pointer
    .slice(1)
    .split("/")
    .map((k) => k.replaceAll("~1", "/").replaceAll("~0", "~"));
  let parent = copy as Record<string, unknown>;
  for (const key of keys.slice(0, -1)) parent = parent[key] as Record<string, unknown>;
  parent[keys.at(-1) as string] = kept;
  return copy;
}

/** The findings a map reads out of a model's answer; throws naming the kind and pointer that did not resolve and, on a searched call, the url that is none of the sources, and with `cites`, an item none of whose cited urls is in the given text. An entry with `fromPrompt` drops the items whose url or quote is not in the given text, and with `cites` the cited entries whose url is not in it; it reports how many items it dropped through `log`. */
export function mapFindings(
  output: unknown,
  map: FindingMap,
  seenAt: string,
  given: Given,
  log: (msg: string) => void,
): Finding[] {
  const known = given.sources && new Set(given.sources.map((s) => normalizedUrl(s.url)));
  const givenUrls = urlKeys(given.text);
  const text = collapse(given.text);
  const quoted = (needle: string) => needle !== "" && text.includes(collapse(needle));
  return map.flatMap((entry) => {
    let items: unknown[] = [output];
    if (entry.each !== undefined) {
      const each = resolve(output, entry.each);
      if (!each.found || !Array.isArray(each.value)) {
        throw new Error(
          `finding map ${entry.kind}: each ${entry.each} is not an array in the output`,
        );
      }
      items = each.value;
    }
    const findings = items.flatMap((raw): Finding[] => {
      const item =
        entry.fromPrompt && entry.cites !== undefined
          ? keptCitations(raw, entry.cites, (url) => givenUrls.has(normalizedUrl(url)))
          : raw;
      if (item === undefined) {
        throw new Error(`finding map ${entry.kind}: none of the cited urls is in the given text`);
      }
      const required = (name: "value" | "url", pointer: string) => {
        const at = resolve(item, pointer);
        if (!at.found) throw new Error(`finding map ${entry.kind}: ${name} ${pointer} not found`);
        return at.value;
      };
      const url = required("url", entry.url) as string;
      const quote = entry.quote === undefined ? undefined : resolve(item, entry.quote);
      if (entry.fromPrompt) {
        const urlHolds = givenUrls.has(normalizedUrl(url));
        const quoteHolds = !quote?.found || typeof quote.value !== "string" || quoted(quote.value);
        if (!urlHolds || !quoteHolds) return [];
      } else if (known && !known.has(normalizedUrl(url))) {
        throw new Error(`finding map ${entry.kind}: url ${url} is not one of the search's sources`);
      }
      const value = required("value", entry.value) as JsonValue;
      return [
        {
          kind: entry.kind,
          value: entry.searched ? { ...(value as object), searched: known !== undefined } : value,
          source: { url, ...(quote?.found ? { quote: quote.value as string } : {}) },
          seenAt,
        },
      ];
    });
    if (findings.length < items.length) {
      log(`finding map ${entry.kind} dropped ${items.length - findings.length} of ${items.length}`);
    }
    return findings;
  });
}
