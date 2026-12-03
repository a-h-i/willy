import type { Candidate, Filters } from "@willy/shared";
import { registrableDomain } from "@willy/shared/site";

export type FilterRejection =
  | "blocklisted"
  | "status_excluded"
  | "team_too_large"
  | "region_excluded"
  | "region_not_included"
  | "too_old";

const DAY_MS = 86_400_000;

function norm(value: string): string {
  return value.trim().toLowerCase();
}

export function isBlocklisted(candidate: Candidate, blocklist: string[]): boolean {
  const source = candidate.domain || candidate.url;
  if (!source) return false;
  const resolved = registrableDomain(source);
  if (!("domain" in resolved)) return false;
  return blocklist.some((entry) => {
    const blocked = registrableDomain(entry);
    return "domain" in blocked && blocked.domain === resolved.domain;
  });
}

export function evaluate(
  candidate: Candidate,
  filters: Filters,
  blocklist: string[],
  now: Date,
): { pass: true } | { pass: false; reason: FilterRejection } {
  const { facts } = candidate;
  const fail = (reason: FilterRejection) => ({ pass: false as const, reason });

  if (isBlocklisted(candidate, blocklist)) return fail("blocklisted");

  if (
    facts.status !== undefined &&
    filters.excludeStatuses.map(norm).includes(norm(facts.status))
  ) {
    return fail("status_excluded");
  }

  if (
    filters.maxTeamSize !== null &&
    facts.teamSize !== undefined &&
    facts.teamSize > filters.maxTeamSize
  ) {
    return fail("team_too_large");
  }

  const places = [
    ...(facts.regions ?? []),
    ...(facts.country === undefined ? [] : [facts.country]),
  ].map(norm);
  if (filters.regionsExclude.some((region) => places.includes(norm(region)))) {
    return fail("region_excluded");
  }
  if (
    filters.regionsInclude.length > 0 &&
    places.length > 0 &&
    !filters.regionsInclude.some((region) => places.includes(norm(region)))
  ) {
    return fail("region_not_included");
  }

  if (filters.maxAgeDays !== null && facts.postedAt !== undefined) {
    if (now.getTime() - Date.parse(facts.postedAt) > filters.maxAgeDays * DAY_MS) {
      return fail("too_old");
    }
  }

  return { pass: true };
}
