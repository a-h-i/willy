import type { Finding } from "@willy/shared/engine";
import { wikidataLookup } from "../../steps/wikidata";
import { defineTool, quotaOf } from "../define";
import type { ToolFactory } from "../deps";
import { finding } from "../enrich/findings";
import { STEPS, type WikidataLookupResult } from "../step-schemas";

type Item = NonNullable<WikidataLookupResult["item"]>;

const yearOf = (date: string): number | undefined => {
  const match = /^\s*(\d{4})(?!\d)/.exec(date);
  const year = match ? Number(match[1]) : undefined;
  return year !== undefined && year >= 1800 && year <= 2100 ? year : undefined;
};

/** What Wikidata states about the company: the item's facts citing its page, and its leaders and industries lists, empty when it states none or has no item. */
export function wikidataFacts(item: Item | null, domain: string, seenAt: string): Finding[] {
  const at = {
    url: item ? `https://www.wikidata.org/wiki/${item.id}` : `https://${domain.toLowerCase()}`,
  };
  const out: Finding[] = [];
  const add = (kind: string, value: unknown) =>
    out.push(finding(`wikidata.${kind}`, value, at, seenAt));
  if (item?.employees !== undefined && item.employees >= 1) {
    add("team_size", {
      count: item.employees,
      ...(item.employeesAsOf ? { asOf: item.employeesAsOf } : {}),
    });
  }
  if (item?.hqCountry) add("headquarters", { country: item.hqCountry });
  const year = item?.inception ? yearOf(item.inception) : undefined;
  if (year !== undefined) add("founded", { year });
  const leaders = (item?.leaders ?? [])
    .map((l) => ({ name: l.name.trim(), role: l.role }))
    .filter((l) => l.name);
  add("leaders", { items: leaders });
  add("industries", { items: item?.industries ?? [] });
  return out;
}

const wikidataTool: ToolFactory = (deps) =>
  defineTool({
    name: "facts.wikidata",
    description:
      "Looks a company up on Wikidata by its website for its size, headquarters, founding year, leaders and industries.",
    schema: STEPS.wikidata_lookup.payload,
    lane: "deterministic",
    run: (input, ctx) =>
      quotaOf("facts.wikidata", async () => {
        const { item } = await wikidataLookup(input.domain, {
          fetch: deps.fetch,
          signal: ctx.signal,
          cooldowns: deps.cooldowns,
          spacingMs: deps.spacingMs,
        });
        const seenAt = (deps.now?.() ?? new Date()).toISOString();
        return { findings: wikidataFacts(item, input.domain.trim(), seenAt) };
      }),
  });

export const factsToolFactories: ToolFactory[] = [wikidataTool];
