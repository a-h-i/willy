import type { Candidate, CandidateFacts, Filters } from "@willy/shared";
import { type NewEntity, NewEntitySchema, type StepResult } from "@willy/shared/engine";
import { isSharedHost, registrableDomain } from "@willy/shared/site";
import { evaluate } from "./filters";

export const MAX_ENTITIES = 1000;

export interface AdapterOptions {
  sourceName: string;
  filters?: Filters;
  now: Date;
  log: (msg: string) => void;
}

const FACTS: (keyof CandidateFacts)[] = [
  "teamSize",
  "regions",
  "country",
  "postedAt",
  "batch",
  "status",
  "isHiring",
  "tags",
  "extra",
];

const isHttpUrl = (value: string): boolean => {
  try {
    const { protocol } = new URL(value);
    return (protocol === "http:" || protocol === "https:") && value.length <= 2048;
  } catch {
    return false;
  }
};

const snake = (fact: string): string => fact.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const present = (value: unknown): boolean =>
  value !== undefined &&
  !(Array.isArray(value) && value.length === 0) &&
  !(
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !Object.keys(value).length
  );

const newest = (candidate: Candidate): string | undefined =>
  candidate.facts.postedAt ??
  candidate.tenders
    .map((t) => t.publishedAt)
    .reduce<string | undefined>((a, b) => (a === undefined || b > a ? b : a), undefined);

/** Newest first, entries without a date last. */
const byNewest = (a: Candidate, b: Candidate): number => {
  const [x, y] = [newest(a), newest(b)];
  if (x === y) return 0;
  if (x === undefined) return 1;
  if (y === undefined) return -1;
  return x < y ? 1 : -1;
};

type EntityFinding = NewEntity["findings"][number];

const FindingEntrySchema = NewEntitySchema.shape.findings.element;

function findingsOf(candidate: Candidate, sourceName: string, seenAt: string): EntityFinding[] {
  const source = { url: candidate.sourceUrl };
  const facts = FACTS.map((fact) => [fact, candidate.facts[fact]] as const)
    .filter(([, value]) => present(value))
    .map(([fact, value]) => ({
      kind: `source.${sourceName}.${snake(fact)}`,
      value: value as EntityFinding["value"],
      source,
      seenAt,
    }))
    .filter((finding) => isHttpUrl(finding.source.url));
  const first = candidate.tenders[0];
  if (first && isHttpUrl(first.url)) {
    facts.push({
      kind: "tender.notices",
      value: { items: candidate.tenders } as unknown as EntityFinding["value"],
      source: { url: first.url },
      seenAt,
    });
  }
  return facts;
}

/** Maps a source's candidates to entities: one per registrable domain, filtered, at most 1000 newest. */
export function candidatesToResult(candidates: Candidate[], opts: AdapterOptions): StepResult {
  const { sourceName, filters, now, log } = opts;
  const seen = new Set<string>();
  const kept: { domain: string; candidate: Candidate }[] = [];
  let noDomain = 0;
  let duplicates = 0;
  let filtered = 0;
  for (const candidate of candidates) {
    const input = candidate.domain || candidate.url;
    const resolved = input ? registrableDomain(input) : null;
    if (!resolved || !("domain" in resolved) || isSharedHost(resolved.domain)) {
      noDomain++;
      continue;
    }
    if (seen.has(resolved.domain)) {
      duplicates++;
      continue;
    }
    seen.add(resolved.domain);
    if (filters && !evaluate(candidate, filters, now).pass) {
      filtered++;
      continue;
    }
    kept.push({ domain: resolved.domain, candidate });
  }
  const cut = Math.max(0, kept.length - MAX_ENTITIES);
  if (cut > 0) kept.sort((a, b) => byNewest(a.candidate, b.candidate));
  const seenAt = now.toISOString();
  const entities: NewEntity[] = [];
  let refusedEntities = 0;
  let refusedFindings = 0;
  for (const { domain, candidate } of kept.slice(0, MAX_ENTITIES)) {
    const whole = findingsOf(candidate, sourceName, seenAt);
    const findings = whole.filter((f) => FindingEntrySchema.safeParse(f).success);
    refusedFindings += whole.length - findings.length;
    const entity = {
      type: "company",
      domain,
      name: candidate.name.trim().slice(0, 200) || undefined,
      findings,
    };
    const checked = NewEntitySchema.safeParse(entity);
    if (checked.success) entities.push(checked.data);
    else refusedEntities++;
  }
  if (cut > 0) log(`${sourceName}: cut ${cut} entities beyond the newest ${MAX_ENTITIES}`);
  log(
    `${sourceName}: ${entities.length} kept, ${filtered} filtered, ${noDomain} without a domain, ${duplicates} duplicates, ${refusedEntities} refused entities, ${refusedFindings} refused findings`,
  );
  return { findings: [], entities };
}
