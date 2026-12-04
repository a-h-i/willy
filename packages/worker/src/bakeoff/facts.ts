import {
  acceptExtract,
  countryCode,
  type ExtractDocument,
  type ExtractModel,
  FACTS_OUTPUT_SCHEMA,
  FactsOutputSchema,
  type FactsProviderName,
  type Finding,
  FindingSchema,
  factsPrompt,
  type OrgData,
  renderDocuments,
  type SearchTavilyResult,
  type TeamSizeBand,
  teamSizeBand,
  truncate,
  type WikidataLookupResult,
} from "@willy/shared";
import { createCooldowns } from "../cooldowns";
import type { LlmProvider } from "../llm/provider";
import { wikidataLookup } from "../steps/wikidata";

const MAX_FINDINGS = 20;
const MAX_DOCUMENTS = 10;
const DOCUMENT_PAGE_CHARS = 3000;
const MAX_DOCUMENT_CHARS = 4500;
const MAX_QUERY_NAME = 200;
const MAX_QUERY = 400;
const FOUNDED_TOLERANCE = 1;

export interface FactsCase {
  domain: string;
  name: string;
  siteDocuments: ExtractDocument[];
  orgData: OrgData[];
  searchDocuments: ExtractDocument[];
  /** False for a company whose pages step stored no site data; the `site` tier skips it. */
  hasSiteData?: boolean;
}

export interface FactsAnswer {
  domain: string;
  teamSizeBand: TeamSizeBand;
  hqCountry: string | null;
  foundedYear: number | null;
  where: { teamSize?: string; hq?: string; founded?: string };
}

export interface TierResult {
  domain: string;
  findings: Finding[];
  rejected: number;
  ok: boolean;
  error?: string;
  seconds: number;
  promptTokens?: number;
}

export interface TierRun {
  label: string;
  tier: FactsProviderName;
  model: string | null;
  provider?: ExtractModel["provider"];
  results: TierResult[];
}

export interface TierDeps {
  providers: Record<string, LlmProvider>;
  fetch: typeof fetch;
  signal: AbortSignal;
}

export type Kind = "team_size" | "headquarters" | "founded";

export interface KindScore {
  coverage: number;
  accuracy: number;
  correctShare: number;
}

export interface TierScore {
  team_size: KindScore;
  headquarters: KindScore;
  founded: KindScore;
  /** Mean over the kinds of the right findings divided by the run's companies the sheet knows. */
  correctShare: number;
  quotePassShare: number;
  secondsPerCompany: number;
  linkedinTeamSizeShare: number;
}

function yearOf(date: string): number | undefined {
  const match = /^\s*(\d{4})(?!\d)/.exec(date);
  return match ? Number(match[1]) : undefined;
}

function accepted(candidate: unknown): Finding[] {
  const parsed = FindingSchema.safeParse(candidate);
  return parsed.success ? [parsed.data] : [];
}

/** The findings a site's JSON-LD organizations state, each with its page as the source. */
export function siteFindings(orgData: OrgData[]): Finding[] {
  const out: unknown[] = [];
  for (const org of orgData) {
    const base = { sources: [{ url: org.url }], jobId: null };
    const staff = org.numberOfEmployees;
    const count = staff?.value ?? staff?.max ?? staff?.min;
    if (staff && count !== undefined) {
      out.push({
        ...base,
        kind: "team_size",
        value: { count, min: staff.min, max: staff.max },
      });
    }
    const country = org.addressCountry && countryCode(org.addressCountry);
    if (country) {
      out.push({
        ...base,
        kind: "headquarters",
        value: { country, ...(org.addressLocality ? { city: org.addressLocality } : {}) },
      });
    }
    const year = org.foundingDate ? yearOf(org.foundingDate) : undefined;
    if (year !== undefined) out.push({ ...base, kind: "founded", value: { year } });
    for (const name of org.founders) {
      out.push({ ...base, kind: "leader", value: { name: name.trim(), role: "founder" } });
    }
  }
  return out.flatMap(accepted).slice(0, MAX_FINDINGS);
}

/** The findings a Wikidata item states, with the item's page as the source. */
export function wikidataFindings(result: WikidataLookupResult): Finding[] {
  const { item } = result;
  if (!item) return [];
  const base = { sources: [{ url: `https://www.wikidata.org/wiki/${item.id}` }], jobId: null };
  const out: unknown[] = [];
  if (item.employees !== undefined) {
    const asOf = item.employeesAsOf ? { asOf: item.employeesAsOf } : {};
    out.push({ ...base, kind: "team_size", value: { count: item.employees, ...asOf } });
  }
  if (item.hqCountry) {
    out.push({ ...base, kind: "headquarters", value: { country: item.hqCountry } });
  }
  const year = item.inception ? yearOf(item.inception) : undefined;
  if (year !== undefined) out.push({ ...base, kind: "founded", value: { year } });
  for (const leader of item.leaders) {
    out.push({ ...base, kind: "leader", value: { name: leader.name.trim(), role: leader.role } });
  }
  return out.flatMap(accepted).slice(0, MAX_FINDINGS);
}

/** The company web search the facts flow asks: the name without double quotes, quoted, then the domain and what to look for. */
export function searchQuery(name: string, domain: string): string {
  const quoted = truncate(name.replaceAll('"', ""), MAX_QUERY_NAME);
  return truncate(`"${quoted}" ${domain} company employees headquarters founded`, MAX_QUERY);
}

function onSite(url: string, domain: string): boolean {
  const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  const site = domain.toLowerCase();
  return host === site || host.endsWith(`.${site}`);
}

/** The documents a model reads from a frozen search: results off the company's site, best score first, at most 10 with refs `d1`…. */
export function searchDocumentsOf(
  results: SearchTavilyResult["results"],
  domain: string,
): ExtractDocument[] {
  return results
    .filter((r) => !onSite(r.url, domain))
    .sort((a, b) => b.score - a.score || a.url.localeCompare(b.url))
    .slice(0, MAX_DOCUMENTS)
    .map((r, i) => {
      const text = truncate(r.text ?? "", DOCUMENT_PAGE_CHARS);
      return {
        ref: `d${i + 1}`,
        url: r.url,
        text: truncate(r.snippet ? `${r.snippet}\n\n${text}` : text, MAX_DOCUMENT_CHARS),
      };
    });
}

/** How many values the model's answer offers: one per non-null core kind and one per leader. */
function offered(output: unknown): number | null {
  const parsed = FactsOutputSchema.safeParse(output);
  if (!parsed.success) return null;
  const { team_size, headquarters, founded, leaders } = parsed.data;
  return [team_size, headquarters, founded].filter((v) => v !== null).length + leaders.length;
}

async function readDocuments(
  c: FactsCase,
  tier: "search-remote" | "search-local" | "pages",
  model: ExtractModel | null,
  deps: TierDeps,
): Promise<{ findings: Finding[]; rejected: number }> {
  if (!model) throw new Error(`the ${tier} tier needs a model`);
  const provider = Object.hasOwn(deps.providers, model.provider)
    ? deps.providers[model.provider]
    : undefined;
  if (!provider) throw new Error(`no ${model.provider} provider`);
  const documents = tier === "pages" ? c.siteDocuments : c.searchDocuments;
  const prompt = factsPrompt(c);
  const output = await provider.generateJson({
    model: model.model,
    options: model.options,
    system: prompt.system,
    prompt: `${prompt.user}\n\n${renderDocuments(documents)}`,
    jsonSchema: FACTS_OUTPUT_SCHEMA,
    signal: deps.signal,
  });
  const count = offered(output);
  if (count === null) throw new Error("the answer does not match the facts schema");
  const findings = acceptExtract(output, documents, null);
  return { findings, rejected: Math.max(0, count - findings.length) };
}

/** Runs one tier on one company; a failure is a result with `ok: false`. */
export async function runTier(
  tier: FactsProviderName,
  c: FactsCase,
  model: ExtractModel | null,
  deps: TierDeps,
): Promise<TierResult> {
  const started = performance.now();
  const seconds = () => (performance.now() - started) / 1000;
  try {
    let read: { findings: Finding[]; rejected: number };
    if (tier === "site") read = { findings: siteFindings(c.orgData), rejected: 0 };
    else if (tier === "wikidata") {
      const result = await wikidataLookup(c.domain, {
        fetch: deps.fetch,
        signal: deps.signal,
        cooldowns: createCooldowns(),
      });
      read = { findings: wikidataFindings(result), rejected: 0 };
    } else read = await readDocuments(c, tier, model, deps);
    return { domain: c.domain, ...read, ok: true, seconds: seconds() };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return {
      domain: c.domain,
      findings: [],
      rejected: 0,
      ok: false,
      error: truncate(error, 300),
      seconds: seconds(),
    };
  }
}

const share = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);

function isLinkedin(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "linkedin.com" || host.endsWith(".linkedin.com");
  } catch {
    return false;
  }
}

function isKnown(kind: Kind, answer: FactsAnswer): boolean {
  if (kind === "team_size") return answer.teamSizeBand !== "unknown";
  return (kind === "headquarters" ? answer.hqCountry : answer.foundedYear) !== null;
}

function rightFor(kind: Kind, finding: Finding, answer: FactsAnswer): boolean | null {
  if (kind === "team_size" && finding.kind === "team_size") {
    return answer.teamSizeBand === "unknown"
      ? null
      : teamSizeBand(finding.value.count) === answer.teamSizeBand;
  }
  if (kind === "headquarters" && finding.kind === "headquarters") {
    return answer.hqCountry === null ? null : finding.value.country === answer.hqCountry;
  }
  if (kind === "founded" && finding.kind === "founded") {
    return answer.foundedYear === null
      ? null
      : Math.abs(finding.value.year - answer.foundedYear) <= FOUNDED_TOLERANCE;
  }
  return null;
}

/** Per kind the share of companies with a finding (coverage) and the share of those the sheet knows that match it (accuracy: team size by band, country equal, year within one), plus the quote pass share, seconds and linkedin share. */
export function scoreTier(run: TierRun, answers: FactsAnswer[]): TierScore {
  const byDomain = new Map(answers.map((a) => [a.domain, a]));
  const kinds: Kind[] = ["team_size", "headquarters", "founded"];
  const score = {} as Record<Kind, KindScore>;
  for (const kind of kinds) {
    let found = 0;
    let foundKnown = 0;
    let known = 0;
    let right = 0;
    for (const r of run.results) {
      const answer = byDomain.get(r.domain);
      const finding = r.findings.find((f) => f.kind === kind);
      if (finding) found++;
      if (answer && isKnown(kind, answer)) known++;
      const verdict = finding && answer ? rightFor(kind, finding, answer) : null;
      if (verdict === null) continue;
      foundKnown++;
      if (verdict) right++;
    }
    score[kind] = {
      coverage: share(found, run.results.length),
      accuracy: share(right, foundKnown),
      correctShare: share(right, known),
    };
  }
  const acceptedCount = run.results.reduce((n, r) => n + r.findings.length, 0);
  const rejected = run.results.reduce((n, r) => n + r.rejected, 0);
  const teamSizes = run.results.flatMap((r) => r.findings.filter((f) => f.kind === "team_size"));
  const linkedin = teamSizes.filter((f) => f.sources.some((s) => isLinkedin(s.url)));
  const seconds = run.results.reduce((n, r) => n + r.seconds, 0);
  return {
    ...score,
    correctShare: share(
      kinds.reduce((n, k) => n + score[k].correctShare, 0),
      kinds.length,
    ),
    quotePassShare: share(acceptedCount, acceptedCount + rejected),
    secondsPerCompany: share(seconds, run.results.length),
    linkedinTeamSizeShare: share(linkedin.length, teamSizes.length),
  };
}
