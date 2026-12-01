import { z } from "zod";
import type { CandidateFacts } from "./companies";

export const RegionSchema = z.enum(["europe", "us_canada", "remote", "other"]);
export type Region = z.infer<typeof RegionSchema>;

export const CompanyFactsSchema = z.object({
  teamSize: z.number().optional(),
  region: RegionSchema.optional(),
  isHiring: z.boolean().optional(),
  foundedYear: z.number().int().optional(),
});
export type CompanyFacts = z.infer<typeof CompanyFactsSchema>;

const EUROPE = new Set(
  [
    "europe",
    "austria,at",
    "belgium,be",
    "bulgaria,bg",
    "croatia,hr",
    "cyprus,cy",
    "czech republic,czechia,cz",
    "denmark,dk",
    "estonia,ee",
    "finland,fi",
    "france,fr",
    "germany,de",
    "greece,gr",
    "hungary,hu",
    "ireland,ie",
    "italy,it",
    "latvia,lv",
    "lithuania,lt",
    "luxembourg,lu",
    "malta,mt",
    "netherlands,the netherlands,nl",
    "poland,pl",
    "portugal,pt",
    "romania,ro",
    "slovakia,sk",
    "slovenia,si",
    "spain,es",
    "sweden,se",
    "iceland,is",
    "liechtenstein,li",
    "norway,no",
    "united kingdom,uk,great britain,gb,england,scotland,wales",
    "switzerland,ch",
  ].flatMap((g) => g.split(",")),
);

const US_CANADA = new Set([
  "united states",
  "united states of america",
  "usa",
  "us",
  "canada",
  "america / canada",
]);

const REGION_PRIORITY: Region[] = ["europe", "us_canada", "remote", "other"];

function classify(raw: string): Region | undefined {
  const token = raw.trim().toLowerCase();
  if (!token) return undefined;
  if (EUROPE.has(token)) return "europe";
  if (US_CANADA.has(token)) return "us_canada";
  if (/remote/i.test(token)) return "remote";
  return "other";
}

function bestRegion(regions: (Region | undefined)[]): Region | undefined {
  return REGION_PRIORITY.find((r) => regions.includes(r));
}

/** The highest-priority region named in a candidate's regions and country. */
export function regionOf(facts: CandidateFacts): Region | undefined {
  return bestRegion(
    [...(facts.regions ?? []), ...(facts.country ? [facts.country] : [])].map(classify),
  );
}

/** Merges the facts of every source of one company. */
export function companyFacts(sources: { facts: CandidateFacts }[]): CompanyFacts {
  const out: CompanyFacts = {};
  const sizes = sources.flatMap((s) => (s.facts.teamSize === undefined ? [] : [s.facts.teamSize]));
  if (sizes.length) out.teamSize = Math.max(...sizes);
  const region = bestRegion(sources.map((s) => regionOf(s.facts)));
  if (region) out.region = region;
  const hiring = sources.flatMap((s) => (s.facts.isHiring === undefined ? [] : [s.facts.isHiring]));
  if (hiring.length) out.isHiring = hiring.some(Boolean);
  const years = sources.flatMap((s) =>
    s.facts.batch && s.facts.postedAt ? [new Date(s.facts.postedAt).getUTCFullYear()] : [],
  );
  if (years.length) out.foundedYear = Math.min(...years);
  return out;
}

export const TeamSizeBandSchema = z.enum(["1-10", "11-50", "51-200", "201+", "unknown"]);
export type TeamSizeBand = z.infer<typeof TeamSizeBandSchema>;

export function teamSizeBand(n?: number): TeamSizeBand {
  if (n === undefined) return "unknown";
  if (n <= 10) return "1-10";
  if (n <= 50) return "11-50";
  if (n <= 200) return "51-200";
  return "201+";
}
