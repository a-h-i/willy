import { z } from "zod";
import type { CandidateFacts } from "./companies";
import { FACT_SIGNAL_TYPES, type Signal } from "./signals";

export const RegionSchema = z.enum(["europe", "us_canada", "remote", "other"]);
export type Region = z.infer<typeof RegionSchema>;

export const CompanyFactsSchema = z.object({
  teamSize: z.number().optional(),
  region: RegionSchema.optional(),
  isHiring: z.boolean().optional(),
  foundedYear: z.number().int().optional(),
  hqCountry: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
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
  "ca",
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

/** The region of an ISO country code. */
export function regionOfCountry(code: string): Region {
  return classify(code) ?? "other";
}

type PickSignal<S> = S extends Signal ? Pick<S, "type" | "value"> : never;
export type FactSignal = PickSignal<Extract<Signal, { type: (typeof FACT_SIGNAL_TYPES)[number] }>>;

/** The fact signals among a company's signals. */
export function factSignalsOf(list: { type: string; value: unknown }[]): FactSignal[] {
  return list.filter((s): s is FactSignal =>
    (FACT_SIGNAL_TYPES as readonly string[]).includes(s.type),
  );
}

/** Merges the facts of every source of one company; fact signals win over the source columns. */
export function companyFacts(
  sources: { facts: CandidateFacts }[],
  factSignals: FactSignal[] = [],
): CompanyFacts {
  const out: CompanyFacts = {};
  const sizes = factSignals.flatMap((f) => (f.type === "team_size" ? [f.value.count] : []));
  const sourceSizes = sources.flatMap((s) =>
    s.facts.teamSize === undefined ? [] : [s.facts.teamSize],
  );
  const size = sizes.length ? sizes : sourceSizes;
  if (size.length) out.teamSize = Math.max(...size);
  const hq = factSignals.find((f) => f.type === "headquarters");
  if (hq?.type === "headquarters") out.hqCountry = hq.value.country;
  const region = bestRegion(sources.map((s) => regionOf(s.facts)));
  if (region) out.region = region;
  else if (out.hqCountry) out.region = regionOfCountry(out.hqCountry);
  const hiring = sources.flatMap((s) => (s.facts.isHiring === undefined ? [] : [s.facts.isHiring]));
  if (hiring.length) out.isHiring = hiring.some(Boolean);
  const signalYears = factSignals.flatMap((f) => (f.type === "founded" ? [f.value.year] : []));
  const batchYears = sources.flatMap((s) =>
    s.facts.batch && s.facts.postedAt ? [new Date(s.facts.postedAt).getUTCFullYear()] : [],
  );
  const years = signalYears.length ? signalYears : batchYears;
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
