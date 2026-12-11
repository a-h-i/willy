import {
  ContactCreateSchema,
  ContactFieldsSchema,
  type ContactRole,
  ContactRoleSchema,
  type ContactUrl,
  LeaderRoleSchema,
  nameKey,
  normaliseUrl,
  roleKindsOf,
} from "@willy/shared";
import { eq } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import { contactNameKeys, contacts } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { touchLead } from "../leads/lifecycle";
import { MAX_URLS } from "./save";

/** A person a leaders fact names, with the page that names them. */
export interface Leader {
  name: string;
  role?: string;
  url?: string;
}

interface Group {
  name: string;
  title?: string;
  roleKinds: Set<ContactRole>;
  urls: Set<string>;
}

/** The role kinds and title of a leader's role: a known leader role gives its kind, any other text is a title. */
function roleOf(role: string | undefined): { kinds: ContactRole[]; title?: string } {
  const leaderRole = LeaderRoleSchema.safeParse(role);
  if (leaderRole.success) return { kinds: roleKindsOf(leaderRole.data, undefined) };
  const title = role?.trim() || undefined;
  return { kinds: roleKindsOf(undefined, title), title };
}

/** Leaders grouped by name key, with normalised URLs; invalid URLs and empty names are dropped. */
function groupLeaders(leaders: Leader[]): Map<string, Group> {
  const groups = new Map<string, Group>();
  for (const leader of leaders) {
    const key = nameKey(leader.name);
    if (key === "") continue;
    let group = groups.get(key);
    if (!group) {
      group = { name: leader.name.trim(), roleKinds: new Set(), urls: new Set() };
      groups.set(key, group);
    }
    const { kinds, title } = roleOf(leader.role);
    group.title ??= title;
    for (const kind of kinds) group.roleKinds.add(kind);
    const url = leader.url === undefined ? null : normaliseUrl(leader.url);
    if (url) group.urls.add(url);
  }
  return groups;
}

/** The stored URLs with a leader fact badge on each found URL; null when nothing is new. A removed URL stays removed. */
function mergeUrls(stored: ContactUrl[], found: Set<string>, now: Date): ContactUrl[] | null {
  const urls = stored.map((u) => ({ ...u, sources: [...u.sources] }));
  let changed = false;
  for (const url of found) {
    let entry = urls.find((u) => u.url === url);
    if (entry?.removedAt) continue;
    if (!entry) {
      if (urls.filter((u) => !u.removedAt).length >= MAX_URLS) continue;
      entry = { url, sources: [], verified: false };
      urls.push(entry);
    }
    if (entry.sources.some((s) => s.source === "leader_signal")) continue;
    entry.sources.push({ source: "leader_signal", seenAt: now.toISOString() });
    changed = true;
  }
  return changed ? urls : null;
}

/** Role kinds in enum order, `other` only when no other kind is there. */
function orderedKinds(kinds: Iterable<ContactRole>): ContactRole[] {
  const set = new Set(kinds);
  if (set.size > 1) set.delete("other");
  return ContactRoleSchema.options.filter((r) => set.has(r));
}

/** True when the group's name and title pass the limits a contact save enforces. */
function isSavable(group: Group): boolean {
  return (
    ContactCreateSchema.shape.name.safeParse(group.name).success &&
    ContactFieldsSchema.shape.title.safeParse(group.title ?? null).success
  );
}

/** Merges leaders into the company's contacts under its lock, matching any name key a contact has had: adds URLs with a leader fact badge, fills fields a person has not set, never revives a hidden contact or re-adds a removed URL; a new person without an http(s) URL is skipped. */
export async function mergeLeaderContacts(
  tx: Tx,
  companyId: string,
  leaders: Leader[],
  now: Date,
): Promise<{ created: number; updated: number; skipped: number }> {
  const groups = groupLeaders(leaders);
  let skipped = 0;
  for (const [key, group] of groups) {
    if (!isSavable(group)) {
      groups.delete(key);
      skipped += 1;
    }
  }
  if (groups.size === 0) return { created: 0, updated: 0, skipped };
  if (!(await lockCompany(tx, companyId))) throw new Error(`company ${companyId} not found`);
  const stored = await tx
    .select({ key: contactNameKeys.nameKey, contact: contacts })
    .from(contactNameKeys)
    .innerJoin(contacts, eq(contacts.id, contactNameKeys.contactId))
    .where(eq(contactNameKeys.companyId, companyId));
  const byKey = new Map(stored.map(({ key, contact }) => [key, contact]));
  let created = 0;
  let updated = 0;
  for (const [key, group] of groups) {
    const existing = byKey.get(key);
    if (!existing) {
      const urls = mergeUrls([], group.urls, now);
      if (!urls) {
        skipped += 1;
        continue;
      }
      const [inserted] = await tx
        .insert(contacts)
        .values({
          companyId,
          name: group.name,
          nameKey: key,
          title: group.title ?? null,
          roleKinds: orderedKinds(group.roleKinds),
          urls,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: contacts.id });
      if (!inserted) throw new Error("contact insert returned no row");
      await tx.insert(contactNameKeys).values({ companyId, nameKey: key, contactId: inserted.id });
      created += 1;
      continue;
    }
    if (existing.hiddenAt) continue;
    const set: Partial<typeof contacts.$inferInsert> = {};
    const userSet = new Set(existing.userFields);
    if (!userSet.has("title") && group.title !== undefined && group.title !== existing.title) {
      set.title = group.title;
    }
    if (!userSet.has("roleKinds")) {
      const kinds = orderedKinds([...existing.roleKinds, ...group.roleKinds]);
      if (kinds.join() !== existing.roleKinds.join()) set.roleKinds = kinds;
    }
    const urls = mergeUrls(existing.urls, group.urls, now);
    if (urls) set.urls = urls;
    if (Object.keys(set).length === 0) continue;
    await tx
      .update(contacts)
      .set({ ...set, updatedAt: now })
      .where(eq(contacts.id, existing.id));
    updated += 1;
  }
  if (created + updated > 0) touchLead(tx, companyId);
  return { created, updated, skipped };
}
