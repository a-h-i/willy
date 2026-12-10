import { registerViewPolicy } from "../engine";

const FACTS = ["team_size", "headquarters", "founded", "leaders"] as const;

for (const fact of FACTS) {
  registerViewPolicy({
    kind: `fact.${fact}`,
    firstOf: [`wikidata.${fact}`, `jsonld.${fact}`],
  });
}
registerViewPolicy({ kind: "fact.industries", firstOf: ["wikidata.industries"] });
