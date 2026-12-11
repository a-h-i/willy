import { nameKey } from "@willy/shared";
import type { JsonValue } from "@willy/shared/engine";
import { derivedFrom, registerViewPolicy } from "../engine";

const MAX_LEADERS = 5;
const MAX_NOTICES = 20;

const hasValue = (value: JsonValue): boolean => {
  if (value === null) return false;
  const items = typeof value === "object" ? (value as { items?: unknown }).items : null;
  return !(Array.isArray(items) && items.length === 0);
};

const FACTS = ["team_size", "headquarters", "founded"] as const;
const PRODUCERS = ["search_read", "wikidata", "jsonld", "pages_read"] as const;

for (const fact of FACTS) {
  registerViewPolicy({
    kind: `fact.${fact}`,
    firstOf: PRODUCERS.map((producer) => `${producer}.${fact}`),
    present: hasValue,
  });
}
registerViewPolicy({
  kind: "fact.industries",
  firstOf: ["wikidata.industries", "search_read.industries", "pages_read.industries"],
  present: hasValue,
});
registerViewPolicy({
  kind: "fact.leaders",
  unionOf: PRODUCERS.map((producer) => `${producer}.leaders`),
  key: (item) => nameKey(String((item as { name?: unknown } | null)?.name ?? "")),
  cap: MAX_LEADERS,
});
registerViewPolicy({
  kind: "tender.notices",
  unionRows: {
    keyFields: ["source", "noticeId", "role"],
    newestField: "publishedAt",
    cap: MAX_NOTICES,
  },
});

/** Kinds a fit never reads: earlier fits and the site's plumbing. */
const LEFT_OUT = new Set(["fit", "site.final_url", "site.links", "site.feeds", "source.manual"]);

/** The kinds of a view a fit reads: none left out, and a present derived kind in place of the kinds it was taken from. */
export function readKinds(findings: Record<string, unknown>): string[] {
  const members = new Set(
    [...derivedFrom()].flatMap(([kind, from]) => (findings[kind] ? from : [])),
  );
  return Object.keys(findings).filter((kind) => !LEFT_OUT.has(kind) && !members.has(kind));
}

/** The kind a stored finding is read under: the derived kind it feeds, else its own; undefined for a kind a fit never reads. */
export function readUnder(kind: string): string | undefined {
  if (LEFT_OUT.has(kind)) return undefined;
  for (const [derived, from] of derivedFrom()) if (from.includes(kind)) return derived;
  return kind;
}
