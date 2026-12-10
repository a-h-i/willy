import type { JsonValue } from "@willy/shared/engine";
import { registerViewPolicy } from "../engine";

const FACTS = ["team_size", "headquarters", "founded", "leaders"] as const;

const hasItems = (value: JsonValue): boolean => {
  const items =
    typeof value === "object" && value !== null ? (value as { items?: unknown }).items : null;
  return !(Array.isArray(items) && items.length === 0);
};

for (const fact of FACTS) {
  registerViewPolicy({
    kind: `fact.${fact}`,
    firstOf: [`wikidata.${fact}`, `jsonld.${fact}`],
    present: hasItems,
  });
}
registerViewPolicy({
  kind: "fact.industries",
  firstOf: ["wikidata.industries"],
  present: hasItems,
});
