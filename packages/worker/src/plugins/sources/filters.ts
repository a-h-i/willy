import type { Candidate, Filters } from "@willy/shared";

export type FilterRejection =
  | "status_excluded"
  | "team_too_large"
  | "region_excluded"
  | "region_not_included"
  | "too_old";

const DAY_MS = 86_400_000;

const norm = (value: string): string => value.trim().toLowerCase();

/** Whether a candidate's facts pass the filters; unknown facts pass. */
export function evaluate(
  candidate: Candidate,
  filters: Filters,
  now: Date,
): { pass: true } | { pass: false; reason: FilterRejection } {
  const { facts } = candidate;
  const fail = (reason: FilterRejection) => ({ pass: false as const, reason });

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
