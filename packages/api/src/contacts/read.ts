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

function contactsView(
  company: { name: string; domain: string },
  rows: ContactRow[],
  names: Map<string, string>,
): ContactsView {
  const visible = rows.filter((r) => !r.contact.hiddenAt).map((r) => r.contact);
  const views: ContactView[] = visible.map((c) => ({
    id: c.id,
    name: c.name,
    title: c.title,
    roleKinds: c.roleKinds,
    email: c.email,
    emailSource: c.emailSource,
    knownPersonally: c.knownPersonally,
    urls: urlViews(c.urls, company.domain, names),
    updatedAt: c.updatedAt.toISOString(),
  }));
  const hasLinkedIn = views.some((c) => c.urls.some((u) => u.kind === "linkedin"));
  return {
    contacts: views,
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

/** Each lead's visible contacts by name, with its hidden ones apart, in a fixed number of statements; unknown ids are absent. */
export async function contactViews(db: DbOrTx, ids: string[]): Promise<Map<string, ContactsView>> {
  const out = new Map<string, ContactsView>();
  if (ids.length === 0) return out;
  const [found, rows] = await Promise.all([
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
    out.set(company.id, contactsView(company, rowsBy.get(company.id) ?? [], names));
  }
  return out;
}

/** The lead's visible contacts by name, with its hidden ones apart; null for an unknown company. */
export async function listContacts(db: DbOrTx, companyId: string): Promise<ContactsView | null> {
  return (await contactViews(db, [companyId])).get(companyId) ?? null;
}
