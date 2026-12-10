import { nameKey } from "@willy/shared";
import type { JsonValue } from "@willy/shared/engine";
import { registerViewPolicy } from "../engine";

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
