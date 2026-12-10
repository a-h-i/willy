import { registerViewPolicy } from "../engine";

const FACTS = ["team_size", "headquarters", "founded", "leaders"] as const;

for (const fact of FACTS) {
  registerViewPolicy({
    kind: `fact.${fact}`,
    firstOf: [`search_read.${fact}`, `wikidata.${fact}`, `jsonld.${fact}`, `pages_read.${fact}`],
  });
}
registerViewPolicy({ kind: "fact.industries", firstOf: ["wikidata.industries"] });
