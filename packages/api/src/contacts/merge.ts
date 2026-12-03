import {
  type ContactRole,
  ContactRoleSchema,
  type ContactUrl,
  type ContactUrlSource,
  type LeaderRole,
  nameKey,
  normaliseUrl,
  roleKindsOf,
  type UrlSource,
} from "@willy/shared";
import { and, eq, isNotNull } from "drizzle-orm";
import { contactNameKeys, contacts, signals } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { touch } from "../live/touch";

/** A person one source names at a company, with the URLs it found them at. */
export type ContactFinding = {
  name: string;
  title?: string;
  roleKinds: ContactRole[];
  urls: { url: string; source: UrlSource; ref?: string }[];
};

export type ContactReader = (tx: Tx, companyId: string) => Promise<ContactFinding[]>;

/** At most this many URLs a contact shows. */
const MAX_URLS = 20;

/** The company's current `leader` facts, each source page a `leader_signal` URL referring to the signal key. */
export const leaderReader: ContactReader = async (tx, companyId) => {
  const rows = await tx
    .select({ key: signals.key, value: signals.value })
    .from(signals)
    .where(
      and(
        eq(signals.companyId, companyId),
        eq(signals.step, "facts"),
        eq(signals.type, "leader"),
        isNotNull(signals.key),
      ),
    )
    .orderBy(signals.key);
  return rows.map(({ key, value }) => {
    const leader = value as { name: string; role: LeaderRole; sources: string[] };
    return {
      name: leader.name,
      roleKinds: roleKindsOf(leader.role, undefined),
      urls: leader.sources.map((url) => ({
        url,
        source: "leader_signal" as const,
        ref: key as string,
      })),
    };
  });
};

interface Group {
  name: string;
  title?: string;
  roleKinds: Set<ContactRole>;
  urls: Map<string, { source: UrlSource; ref?: string }[]>;
}

/** Findings grouped by name key, with normalised URLs; invalid URLs and empty names are dropped. */
function groupFindings(findings: ContactFinding[]): Map<string, Group> {
  const groups = new Map<string, Group>();
  for (const f of findings) {
    const key = nameKey(f.name);
    if (key === "") continue;
    let group = groups.get(key);
    if (!group) {
      group = { name: f.name.trim(), roleKinds: new Set(), urls: new Map() };
      groups.set(key, group);
    }
    group.title ??= f.title;
    for (const r of f.roleKinds) group.roleKinds.add(r);
    for (const u of f.urls) {
      const url = normaliseUrl(u.url);
      if (!url) continue;
      const badges = group.urls.get(url) ?? [];
      badges.push({ source: u.source, ...(u.ref === undefined ? {} : { ref: u.ref }) });
      group.urls.set(url, badges);
    }
  }
  return groups;
}

/** A leader fact badge is one per URL; a person's or agent's is one per user or token. */
const sameBadge = (a: { source: UrlSource; ref?: string; by?: string }, b: typeof a) =>
  a.source === b.source && (a.source === "leader_signal" || (a.ref === b.ref && a.by === b.by));

/** The stored URLs with the group's new URLs and badges; null when nothing is new. */
function mergeUrls(stored: ContactUrl[], found: Group["urls"], now: Date): ContactUrl[] | null {
  const seenAt = now.toISOString();
  const urls = stored.map((u) => ({ ...u, sources: [...u.sources] }));
  let changed = false;
  for (const [url, badges] of found) {
    let entry = urls.find((u) => u.url === url);
    if (entry?.removedAt) continue;
    if (!entry) {
      if (urls.filter((u) => !u.removedAt).length >= MAX_URLS) continue;
      entry = { url, sources: [], verified: false };
      urls.push(entry);
    }
    for (const badge of badges) {
      if (entry.sources.some((s) => sameBadge(s, badge))) continue;
      const added: ContactUrlSource = { ...badge, seenAt };
      entry.sources.push(added);
      changed = true;
    }
  }
  return changed ? urls : null;
}

/** Role kinds in enum order, `other` only when no other kind is there. */
function orderedKinds(kinds: Iterable<ContactRole>): ContactRole[] {
  const set = new Set(kinds);
  if (set.size > 1) set.delete("other");
  return ContactRoleSchema.options.filter((r) => set.has(r));
}

/** Merges what the readers find into the company's contacts, matching any name key a contact has had; the caller holds the company lock. Adds URLs and badges, fills fields a person has not set, never revives a hidden contact, re-adds a removed URL or deletes, and writes only what is new; a new person without an http(s) URL is skipped. */
export async function mergeContacts(
  tx: Tx,
  companyId: string,
  now: Date,
  readers: ContactReader[] = [leaderReader],
): Promise<{ created: number; updated: number; skipped: number }> {
  const findings = (await Promise.all(readers.map((read) => read(tx, companyId)))).flat();
  const groups = groupFindings(findings);
  if (groups.size === 0) return { created: 0, updated: 0, skipped: 0 };
  const stored = await tx
    .select({ key: contactNameKeys.nameKey, contact: contacts })
    .from(contactNameKeys)
    .innerJoin(contacts, eq(contacts.id, contactNameKeys.contactId))
    .where(eq(contactNameKeys.companyId, companyId));
  const byId = new Map(stored.map(({ contact }) => [contact.id, contact]));
  const idOf = new Map(stored.map(({ key, contact }) => [key, contact.id]));
  let created = 0;
  let updated = 0;
  let skipped = 0;
  for (const [key, group] of groups) {
    const id = idOf.get(key);
    const existing = id === undefined ? undefined : byId.get(id);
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
        .returning();
      if (!inserted) throw new Error("contact insert returned no row");
      await tx.insert(contactNameKeys).values({ companyId, nameKey: key, contactId: inserted.id });
      byId.set(inserted.id, inserted);
      idOf.set(key, inserted.id);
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
    byId.set(existing.id, { ...existing, ...set, updatedAt: now });
    updated += 1;
  }
  if (created + updated > 0) touch(tx, { kind: "lead", companyId });
  return { created, updated, skipped };
}
