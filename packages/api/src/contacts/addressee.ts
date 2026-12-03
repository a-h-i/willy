import {
  type CompanyFacts,
  type ContactRole,
  ContactRoleSchema,
  startsWordIn,
} from "@willy/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { contacts, customerProfileServices, customerProfiles } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx } from "../jobs/queue";
import { type PassingService, passingWithFacts } from "../leads/assess";

export interface Suggestion {
  passing: PassingService[];
  /** serviceId → ids of the profiles in play for it. */
  profilesInPlay: Map<string, string[]>;
  /** In slot order: passing service best first, then the role's first place in the profiles in play, then enum order. */
  addressees: { roleKind: ContactRole; serviceId: string; contactId: string }[];
}

/** A customer profile in play for a lead, with the people-side fields a contact is matched on. */
export interface ProfileInPlay {
  id: string;
  name: string;
  roleKinds: ContactRole[];
  titles: string[];
}

interface Candidate {
  id: string;
  name: string;
  title: string | null;
  roleKinds: ContactRole[];
  hasEmail: boolean;
  verified: number;
  badges: number;
}

interface LinkedProfile extends ProfileInPlay {
  serviceId: string;
  sizeMin: number | null;
  sizeMax: number | null;
  regions: string[];
}

/** True when the company's known facts fit the profile's size range and regions; unknown facts fit. */
function companyFits(p: LinkedProfile, facts: CompanyFacts): boolean {
  const size = facts.teamSize;
  const sizeFits =
    size === undefined ||
    ((p.sizeMin === null || size >= p.sizeMin) && (p.sizeMax === null || size <= p.sizeMax));
  const country = facts.hqCountry;
  const regionFits = p.regions.length === 0 || country === undefined || p.regions.includes(country);
  return sizeFits && regionFits;
}

/** How many of the profiles' title keywords the title has at a word start. */
function keywordMatches(title: string | null, profiles: ProfileInPlay[]): number {
  if (!title) return 0;
  let n = 0;
  for (const p of profiles) for (const k of p.titles) if (startsWordIn(title, k)) n += 1;
  return n;
}

/** True when the profile's roles meet the contact's or one of its title keywords starts a word of the title. */
export function profileMatches(
  p: ProfileInPlay,
  contact: { roleKinds: ContactRole[]; title: string | null },
): boolean {
  return (
    p.roleKinds.some((r) => contact.roleKinds.includes(r)) || keywordMatches(contact.title, [p]) > 0
  );
}

/** The role's first place in any in-play profile's roles; roles no profile names come last. */
function rolePlace(role: ContactRole, profiles: ProfileInPlay[]): number {
  const places = profiles.map((p) => p.roleKinds.indexOf(role)).filter((i) => i >= 0);
  return places.length > 0 ? Math.min(...places) : Number.MAX_SAFE_INTEGER;
}

/** Best first: more keyword matches, then an email, more verified URLs, more badges, then name. */
function better(a: Candidate & { matches: number }, b: Candidate & { matches: number }): number {
  return (
    b.matches - a.matches ||
    Number(b.hasEmail) - Number(a.hasEmail) ||
    b.verified - a.verified ||
    b.badges - a.badges ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
    (a.id < b.id ? -1 : 1)
  );
}

function proposals(
  passing: PassingService[],
  inPlay: Map<string, ProfileInPlay[]>,
  people: Candidate[],
) {
  const roles = ContactRoleSchema.options.filter((r) =>
    people.some((c) => c.roleKinds.includes(r)),
  );
  const out: Suggestion["addressees"] = [];
  for (const service of passing) {
    const profiles = inPlay.get(service.serviceId) ?? [];
    const ordered = roles.toSorted(
      (a, b) =>
        rolePlace(a, profiles) - rolePlace(b, profiles) ||
        ContactRoleSchema.options.indexOf(a) - ContactRoleSchema.options.indexOf(b),
    );
    for (const roleKind of ordered) {
      const [best] = people
        .filter((c) => c.roleKinds.includes(roleKind))
        .map((c) => ({ ...c, matches: keywordMatches(c.title, profiles) }))
        .sort(better);
      if (best) out.push({ roleKind, serviceId: service.serviceId, contactId: best.id });
    }
  }
  return out;
}

/** Each company's suggestion and the profiles in play for any of its passing services, by name. */
export async function suggestWithProfiles(
  db: DbOrTx,
  companyIds: string[],
  now: Date,
): Promise<Map<string, { suggestion: Suggestion; profiles: ProfileInPlay[] }>> {
  const out = new Map<string, { suggestion: Suggestion; profiles: ProfileInPlay[] }>();
  if (companyIds.length === 0) return out;
  const assessed = await passingWithFacts(db, companyIds, now);
  const serviceIds = [
    ...new Set([...assessed.values()].flatMap((a) => a.passing.map((p) => p.serviceId))),
  ];
  const [people, linked] = await Promise.all([
    db
      .select({
        companyId: contacts.companyId,
        id: contacts.id,
        name: contacts.name,
        title: contacts.title,
        roleKinds: contacts.roleKinds,
        hasEmail: sql<boolean>`${contacts.email} IS NOT NULL`,
        verified: sql<number>`(SELECT count(*)::int FROM jsonb_array_elements(${contacts.urls}) AS u
          WHERE (u->>'verified')::boolean AND NOT u ? 'removedAt')`,
        badges: sql<number>`(SELECT coalesce(sum(jsonb_array_length(u->'sources')), 0)::int
          FROM jsonb_array_elements(${contacts.urls}) AS u WHERE NOT u ? 'removedAt')`,
      })
      .from(contacts)
      .where(and(anyId(contacts.companyId, companyIds), isNull(contacts.hiddenAt))),
    serviceIds.length === 0
      ? Promise.resolve([] as LinkedProfile[])
      : db
          .select({
            id: customerProfiles.id,
            name: customerProfiles.name,
            roleKinds: customerProfiles.roleKinds,
            titles: customerProfiles.titles,
            serviceId: customerProfileServices.serviceId,
            sizeMin: customerProfiles.sizeMin,
            sizeMax: customerProfiles.sizeMax,
            regions: customerProfiles.regions,
          })
          .from(customerProfiles)
          .innerJoin(
            customerProfileServices,
            eq(customerProfileServices.profileId, customerProfiles.id),
          )
          .where(anyId(customerProfileServices.serviceId, serviceIds))
          .orderBy(asc(customerProfiles.name), asc(customerProfiles.id)),
  ]);
  const peopleBy = groupBy(people, (c) => c.companyId);
  for (const id of companyIds) {
    const found = assessed.get(id);
    if (!found) continue;
    const inPlay = new Map<string, ProfileInPlay[]>();
    const all = new Map<string, ProfileInPlay>();
    for (const service of found.passing) {
      const fitting = linked.filter(
        (p) => p.serviceId === service.serviceId && companyFits(p, found.facts),
      );
      inPlay.set(service.serviceId, fitting);
      for (const p of fitting) all.set(p.id, p);
    }
    const suggestion: Suggestion = {
      passing: found.passing,
      profilesInPlay: new Map([...inPlay].map(([s, ps]) => [s, ps.map((p) => p.id)])),
      addressees: proposals(found.passing, inPlay, peopleBy.get(id) ?? []),
    };
    out.set(id, {
      suggestion,
      profiles: [...all.values()].map(({ id, name, roleKinds, titles }) => ({
        id,
        name,
        roleKinds,
        titles,
      })),
    });
  }
  return out;
}

/** Each company's passing services, profiles in play and proposed addressee per role and service, in a fixed number of queries. */
export async function suggest(
  db: DbOrTx,
  companyIds: string[],
  now: Date,
): Promise<Map<string, Suggestion>> {
  const found = await suggestWithProfiles(db, companyIds, now);
  return new Map([...found].map(([id, { suggestion }]) => [id, suggestion]));
}
