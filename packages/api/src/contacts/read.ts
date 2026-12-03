import {
  type ContactsView,
  type ContactUrl,
  type ContactUrlView,
  type ContactView,
  scrapeStateOf,
  urlKind,
} from "@willy/shared";
import { asc, eq } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { companies, contacts, users } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx } from "../jobs/queue";
import {
  type ProfileInPlay,
  profileMatches,
  type Suggestion,
  suggestWithProfiles,
} from "./addressee";

const PEOPLE_SEARCH = "https://www.linkedin.com/search/results/people/?keywords=";

/** The user ids behind `user` badges on these URLs. */
const badgeUsers = (urls: ContactUrl[]) =>
  urls.flatMap((u) => u.sources.flatMap((s) => (s.source === "user" && s.by ? [s.by] : [])));

function urlViews(
  urls: ContactUrl[],
  domain: string,
  names: Map<string, string>,
): ContactUrlView[] {
  return urls
    .filter((u) => !u.removedAt)
    .map((u) => ({
      url: u.url,
      kind: urlKind(u.url, domain),
      scrape: scrapeStateOf(u.url),
      verified: u.verified,
      sources: u.sources.map((s) => ({
        source: s.source,
        label:
          s.source === "leader_signal"
            ? "leader fact"
            : s.source === "user"
              ? (names.get(s.by ?? "") ?? "a user")
              : (s.ref ?? "an agent"),
        seenAt: s.seenAt,
      })),
    }));
}

type ContactRow = { contact: typeof contacts.$inferSelect; hiddenByName: string | null };
type Suggested = { suggestion: Suggestion; profiles: ProfileInPlay[] };

function contactsView(
  company: { name: string; domain: string },
  rows: ContactRow[],
  found: Suggested | undefined,
  names: Map<string, string>,
): ContactsView {
  const visible = rows.filter((r) => !r.contact.hiddenAt).map((r) => r.contact);
  const addressees = found?.suggestion.addressees ?? [];
  const slugOf = new Map((found?.suggestion.passing ?? []).map((p) => [p.serviceId, p.slug]));
  const profiles = (found?.profiles ?? []).toSorted((a, b) => (a.name < b.name ? -1 : 1));
  const views: ContactView[] = visible.map((c) => ({
    id: c.id,
    name: c.name,
    title: c.title,
    roleKinds: c.roleKinds,
    email: c.email,
    emailSource: c.emailSource,
    knownPersonally: c.knownPersonally,
    urls: urlViews(c.urls, company.domain, names),
    matchedProfiles: profiles
      .filter((p) => profileMatches(p, c))
      .map(({ id, name }) => ({ id, name })),
    proposedFor: addressees
      .filter((a) => a.contactId === c.id)
      .map((a) => ({ roleKind: a.roleKind, serviceSlug: slugOf.get(a.serviceId) ?? "" })),
    updatedAt: c.updatedAt.toISOString(),
  }));
  const slot = (id: string) => {
    const i = addressees.findIndex((a) => a.contactId === id);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  const ordered = views
    .map((view, i) => ({ view, i }))
    .sort((a, b) => slot(a.view.id) - slot(b.view.id) || a.i - b.i)
    .map(({ view }) => view);
  const hasLinkedIn = ordered.some((c) => c.urls.some((u) => u.kind === "linkedin"));
  return {
    contacts: ordered,
    hidden: rows.flatMap(({ contact, hiddenByName }) =>
      contact.hiddenAt && contact.hiddenBy && hiddenByName !== null
        ? [
            {
              id: contact.id,
              name: contact.name,
              hiddenAt: contact.hiddenAt.toISOString(),
              hiddenBy: { id: contact.hiddenBy, name: hiddenByName },
            },
          ]
        : [],
    ),
    peopleSearchUrl: hasLinkedIn ? null : `${PEOPLE_SEARCH}${encodeURIComponent(company.name)}`,
  };
}

/** Each lead's visible contacts, proposed addressees first in slot order, then by name, with its hidden ones apart, in a fixed number of statements; unknown ids are absent. */
export async function contactViews(
  db: DbOrTx,
  ids: string[],
  now: Date,
): Promise<Map<string, ContactsView>> {
  const out = new Map<string, ContactsView>();
  if (ids.length === 0) return out;
  const [found, rows, suggested] = await Promise.all([
    db
      .select({ id: companies.id, name: companies.name, domain: companies.domain })
      .from(companies)
      .where(anyId(companies.id, ids)),
    db
      .select({ contact: contacts, hiddenByName: users.name })
      .from(contacts)
      .leftJoin(users, eq(users.id, contacts.hiddenBy))
      .where(anyId(contacts.companyId, ids))
      .orderBy(asc(contacts.name), asc(contacts.id)),
    suggestWithProfiles(db, ids, now),
  ]);
  const userIds = [
    ...new Set(rows.flatMap((r) => (r.contact.hiddenAt ? [] : badgeUsers(r.contact.urls)))),
  ];
  const names = new Map(
    (
      await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(anyId(users.id, userIds))
    ).map((u) => [u.id, u.name]),
  );
  const rowsBy = groupBy(rows, (r) => r.contact.companyId);
  for (const company of found) {
    out.set(
      company.id,
      contactsView(company, rowsBy.get(company.id) ?? [], suggested.get(company.id), names),
    );
  }
  return out;
}

/** The lead's visible contacts, proposed addressees first in slot order, then by name, with its hidden ones apart; null for an unknown company. */
export async function listContacts(
  db: DbOrTx,
  companyId: string,
  now: Date,
): Promise<ContactsView | null> {
  return (await contactViews(db, [companyId], now)).get(companyId) ?? null;
}
