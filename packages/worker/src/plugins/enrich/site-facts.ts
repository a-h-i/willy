import { countryCode, type OrgData } from "@willy/shared";
import type { Finding } from "@willy/shared/engine";
import { finding } from "./findings";

const MAX_LEADERS = 5;
const MAX_NAME = 120;

function yearOf(date: string): number | undefined {
  const match = /^\s*(\d{4})(?!\d)/.exec(date);
  const year = match ? Number(match[1]) : undefined;
  return year !== undefined && year >= 1800 && year <= 2100 ? year : undefined;
}

function teamSize(org: OrgData) {
  const staff = org.numberOfEmployees;
  const count = staff?.value ?? staff?.max ?? staff?.min;
  if (!staff || count === undefined || count < 1) return undefined;
  return {
    count,
    ...(staff.min !== undefined ? { min: staff.min } : {}),
    ...(staff.max !== undefined ? { max: staff.max } : {}),
  };
}

function headquarters(org: OrgData) {
  const country = org.addressCountry && countryCode(org.addressCountry);
  if (!country) return undefined;
  return { country, ...(org.addressLocality ? { city: org.addressLocality } : {}) };
}

/** The first organization that states a fact, as the finding's value and the organization's page. */
function firstOf<T>(orgs: OrgData[], read: (org: OrgData) => T | undefined) {
  for (const org of orgs) {
    const value = read(org);
    if (value !== undefined) return { value, url: org.url };
  }
  return undefined;
}

/** The facts a site's JSON-LD organizations state: the first organization stating each of team size, headquarters and founding year, and the union of their founders; the leaders are always answered. */
export function siteFacts(orgs: OrgData[], fallbackUrl: string, seenAt: string): Finding[] {
  const out: Finding[] = [];
  const add = (kind: string, found: { value: unknown; url: string } | undefined) => {
    if (found) out.push(finding(kind, found.value, { url: found.url }, seenAt));
  };
  add("jsonld.team_size", firstOf(orgs, teamSize));
  add("jsonld.headquarters", firstOf(orgs, headquarters));
  add(
    "jsonld.founded",
    firstOf(orgs, (org) => {
      const year = org.foundingDate ? yearOf(org.foundingDate) : undefined;
      return year === undefined ? undefined : { year };
    }),
  );
  const leaders = new Map<string, { name: string; role: "founder" }>();
  let leadersUrl: string | undefined;
  for (const org of orgs) {
    for (const founder of org.founders) {
      const name = founder.trim().slice(0, MAX_NAME);
      if (!name || leaders.has(name.toLowerCase()) || leaders.size >= MAX_LEADERS) continue;
      leaders.set(name.toLowerCase(), { name, role: "founder" });
      leadersUrl ??= org.url;
    }
  }
  out.push(
    finding(
      "jsonld.leaders",
      { items: [...leaders.values()] },
      { url: leadersUrl ?? fallbackUrl },
      seenAt,
    ),
  );
  return out;
}
