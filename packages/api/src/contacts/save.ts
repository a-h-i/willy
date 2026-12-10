import {
  type ContactRole,
  ContactRoleSchema,
  type ContactSave,
  ContactSaveSchema,
  type ContactUrl,
  type ContactUrlSource,
  type ContactView,
  nameKey,
  normaliseUrl,
  roleKindsOf,
} from "@willy/shared";
import { and, eq } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { contactNameKeys, contacts } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { type Actor, WEB_VIA } from "../offer/actor";
import { listContacts } from "./read";

/** At most this many URLs a contact shows. */
export const MAX_URLS = 20;

type Issue = { path: (string | number)[]; message: string };

export type ContactSaveOutcome =
  | { ok: true; contact: ContactView; created: boolean; merged: boolean; unchanged: boolean }
  | { error: "not_found" }
  | { error: "contact_not_of_lead" }
  | { error: "contact_name_taken"; contactId: string }
  | { error: "contact_hidden"; contactId: string }
  | { error: "contact_needs_url" }
  | { error: "invalid"; issues: Issue[] };

export type ContactChangeOutcome = { ok: true; unchanged: boolean } | { error: "not_found" };

type Row = typeof contacts.$inferSelect;
type Refusal = Exclude<ContactSaveOutcome, { ok: true }>;
type Written = { id: string; created: boolean; merged: boolean; unchanged: boolean };

/** A field whose value is a person's or agent's choice, so the merge leaves it. */
type UserField = "title" | "roleKinds" | "email";

const ordered = (kinds: ContactRole[]) =>
  ContactRoleSchema.options.filter((r) => kinds.includes(r));

const visibleCount = (urls: ContactUrl[]) => urls.filter((u) => !u.removedAt).length;

/** The actor's badge: `user` from the web, else `assistant` naming the token. */
function badgeOf(actor: Actor, now: Date): ContactUrlSource {
  return actor.via === WEB_VIA
    ? { source: "user", by: actor.userId, seenAt: now.toISOString() }
    : { source: "assistant", ref: actor.via, by: actor.userId, seenAt: now.toISOString() };
}

const sameBadge = (a: ContactUrlSource, b: ContactUrlSource) =>
  a.source === b.source && a.ref === b.ref && a.by === b.by;

/** The stored URLs after the adds and removes, and whether an add put a new URL or badge on it. */
function applyUrls(
  stored: ContactUrl[],
  add: string[],
  remove: string[],
  actor: Actor,
  now: Date,
): { urls: ContactUrl[]; changed: boolean; added: boolean } {
  const urls = stored.map((u) => ({ ...u, sources: [...u.sources] }));
  const badge = badgeOf(actor, now);
  let changed = false;
  let added = false;
  for (const url of add) {
    const entry = urls.find((u) => u.url === url);
    if (!entry) {
      urls.push({ url, sources: [badge], verified: true });
      changed = added = true;
      continue;
    }
    if (entry.removedAt || !entry.verified) {
      delete entry.removedAt;
      delete entry.removedBy;
      entry.verified = true;
      changed = true;
    }
    if (!entry.sources.some((s) => sameBadge(s, badge))) {
      entry.sources.push(badge);
      changed = added = true;
    }
  }
  for (const url of remove) {
    const entry = urls.find((u) => u.url === url);
    if (!entry || entry.removedAt) continue;
    entry.removedAt = now.toISOString();
    entry.removedBy = actor.userId;
    changed = true;
  }
  return { urls, changed, added };
}

/** The input's URLs normalised and deduplicated; an issue when one is in both lists. */
function urlLists(input: ContactSave): { add: string[]; remove: string[] } | Issue {
  const norm = (list: string[] | undefined) => [
    ...new Set((list ?? []).flatMap((u) => normaliseUrl(u) ?? [])),
  ];
  const add = norm(input.addUrls);
  const remove = norm(input.removeUrls);
  const both = add.findIndex((u) => remove.includes(u));
  if (both >= 0) return { path: ["removeUrls"], message: "a URL is both added and removed" };
  return { add, remove };
}

/** The scalar columns the input sends that differ from `row`, and the user fields it sends; the name changes only on an edit by id. */
function scalarChanges(input: ContactSave, row: Row | undefined, actor: Actor) {
  const set: Partial<typeof contacts.$inferInsert> = {};
  const fields: UserField[] = [];
  if (input.contactId !== undefined && input.name !== undefined && input.name !== row?.name) {
    set.name = input.name;
    set.nameKey = nameKey(input.name);
  }
  if (input.title !== undefined) {
    fields.push("title");
    const title = input.title === "" ? null : input.title;
    if (title !== (row?.title ?? null)) set.title = title;
  }
  if (input.roleKinds !== undefined) {
    fields.push("roleKinds");
    const kinds = ordered(input.roleKinds);
    if (kinds.join() !== row?.roleKinds.join()) set.roleKinds = kinds;
  }
  if (input.email !== undefined) {
    fields.push("email");
    const source = input.email === null ? null : actor.via === WEB_VIA ? "user" : "assistant";
    if (input.email !== (row?.email ?? null) || source !== (row?.emailSource ?? null)) {
      set.email = input.email;
      set.emailSource = source;
    }
  }
  if (input.knownPersonally !== undefined && input.knownPersonally !== row?.knownPersonally) {
    set.knownPersonally = input.knownPersonally;
  }
  return { set, fields };
}

/** The contact `input` edits or merges into, matched by any name key it has had; a refusal, or undefined for a new contact. */
async function target(
  tx: Tx,
  companyId: string,
  input: ContactSave,
): Promise<Row | Refusal | undefined> {
  const byKey = async (key: string) =>
    (
      await tx
        .select({ contact: contacts })
        .from(contactNameKeys)
        .innerJoin(contacts, eq(contacts.id, contactNameKeys.contactId))
        .where(and(eq(contactNameKeys.companyId, companyId), eq(contactNameKeys.nameKey, key)))
    )[0]?.contact;
  if (input.contactId === undefined) {
    const match = await byKey(nameKey(input.name ?? ""));
    if (match?.hiddenAt) return { error: "contact_hidden", contactId: match.id };
    return match;
  }
  const [row] = await tx.select().from(contacts).where(eq(contacts.id, input.contactId));
  if (!row) return { error: "not_found" };
  if (row.companyId !== companyId) return { error: "contact_not_of_lead" };
  if (row.hiddenAt) return { error: "contact_hidden", contactId: row.id };
  if (input.name !== undefined && nameKey(input.name) !== row.nameKey) {
    const other = await byKey(nameKey(input.name));
    if (other && other.id !== row.id) {
      return {
        error: other.hiddenAt ? "contact_hidden" : "contact_name_taken",
        contactId: other.id,
      };
    }
  }
  return row;
}

/** Creates, edits or merges one contact of the company under its lock: scalar fields sent replace the stored ones and become the person's, URLs are added (verified, with the actor's badge) or removed; refused unless it ends with a visible URL or is known personally. The view is read after commit; a contact hidden in between answers contact_hidden. */
export async function saveContact(
  db: Db,
  companyId: string,
  input: ContactSave,
  actor: Actor,
  now: Date,
): Promise<ContactSaveOutcome> {
  const parsed = ContactSaveSchema.safeParse(input);
  if (!parsed.success) {
    return {
      error: "invalid",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.map((p) => (typeof p === "symbol" ? String(p) : p)),
        message: i.message,
      })),
    };
  }
  const save = parsed.data;
  const lists = urlLists(save);
  if ("path" in lists) return { error: "invalid", issues: [lists] };
  const written = await db.transaction(async (tx): Promise<Written | Refusal> => {
    if (!(await lockCompany(tx, companyId))) return { error: "not_found" };
    const found = await target(tx, companyId, save);
    if (found && "error" in found) return found;
    const { set, fields } = scalarChanges(save, found, actor);
    const urls = applyUrls(found?.urls ?? [], lists.add, lists.remove, actor, now);
    const shown = visibleCount(urls.urls);
    if (shown > MAX_URLS && shown > visibleCount(found?.urls ?? [])) {
      return {
        error: "invalid",
        issues: [{ path: ["addUrls"], message: `a contact shows at most ${MAX_URLS} URLs` }],
      };
    }
    const known = set.knownPersonally ?? found?.knownPersonally ?? false;
    if (!known && shown === 0) return { error: "contact_needs_url" };
    const userFields = [...new Set([...(found?.userFields ?? []), ...fields])];
    let id: string;
    let unchanged = false;
    if (!found) {
      const name = save.name ?? "";
      const [created] = await tx
        .insert(contacts)
        .values({
          companyId,
          name,
          nameKey: nameKey(name),
          title: set.title ?? null,
          roleKinds: set.roleKinds ?? roleKindsOf(undefined, set.title ?? undefined),
          email: set.email ?? null,
          emailSource: set.emailSource ?? null,
          knownPersonally: known,
          urls: urls.urls,
          userFields,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: contacts.id });
      if (!created) throw new Error("contact insert returned no row");
      id = created.id;
      await tx.insert(contactNameKeys).values({ companyId, nameKey: nameKey(name), contactId: id });
    } else {
      id = found.id;
      const moved = Object.keys(set).length > 0 || urls.changed;
      const newFields = userFields.length !== found.userFields.length;
      unchanged = !moved && !newFields;
      if (!unchanged) {
        await tx
          .update(contacts)
          .set({
            ...set,
            ...(urls.changed ? { urls: urls.urls } : {}),
            ...(newFields ? { userFields } : {}),
            ...(moved ? { updatedAt: now } : {}),
          })
          .where(eq(contacts.id, id));
      }
      if (set.nameKey !== undefined) {
        await tx
          .insert(contactNameKeys)
          .values({ companyId, nameKey: set.nameKey, contactId: id })
          .onConflictDoNothing();
      }
    }
    if (!unchanged) touch(tx, { kind: "lead", companyId });
    return {
      id,
      created: !found,
      merged: !!found && save.contactId === undefined && urls.added,
      unchanged,
    };
  });
  if ("error" in written) return written;
  const { id, ...flags } = written;
  const view = (await listContacts(db, companyId))?.contacts.find((c) => c.id === id);
  if (!view) return { error: "contact_hidden", contactId: id };
  return { ok: true, contact: view, ...flags };
}

/** Runs `change` on the contact under its company's lock; `change` answers whether it wrote, or not_found. */
async function changeContact(
  db: Db,
  contactId: string,
  change: (tx: Tx, row: Row) => Promise<boolean | "not_found">,
): Promise<ContactChangeOutcome> {
  const [owner] = await db
    .select({ companyId: contacts.companyId })
    .from(contacts)
    .where(eq(contacts.id, contactId));
  if (!owner) return { error: "not_found" };
  return db.transaction(async (tx): Promise<ContactChangeOutcome> => {
    await lockCompany(tx, owner.companyId);
    const [row] = await tx.select().from(contacts).where(eq(contacts.id, contactId));
    const wrote = row ? await change(tx, row) : "not_found";
    if (wrote === true) touch(tx, { kind: "lead", companyId: owner.companyId });
    return wrote === "not_found" ? { error: "not_found" } : { ok: true, unchanged: !wrote };
  });
}

/** Marks a visible URL of the contact verified with the actor's badge; not_found when the contact has no such URL. */
export function markUrlVerified(
  db: Db,
  contactId: string,
  url: string,
  actor: Actor,
  now: Date,
): Promise<ContactChangeOutcome> {
  const wanted = normaliseUrl(url);
  const badge = badgeOf(actor, now);
  return changeContact(db, contactId, async (tx, row) => {
    const entry = row.urls.find((u) => u.url === wanted && !u.removedAt);
    if (!entry) return "not_found";
    const badged = entry.sources.some((s) => sameBadge(s, badge));
    if (entry.verified && badged) return false;
    const sources = badged ? entry.sources : [...entry.sources, badge];
    const urls = row.urls.map((u) => (u === entry ? { ...u, sources, verified: true } : u));
    await tx.update(contacts).set({ urls, updatedAt: now }).where(eq(contacts.id, row.id));
    return true;
  });
}

/** Hides the contact, leaving `updated_at`. */
export function hideContact(
  db: Db,
  contactId: string,
  actor: Actor,
  now: Date,
): Promise<ContactChangeOutcome> {
  return changeContact(db, contactId, async (tx, row) => {
    if (row.hiddenAt) return false;
    await tx
      .update(contacts)
      .set({ hiddenAt: now, hiddenBy: actor.userId })
      .where(eq(contacts.id, row.id));
    return true;
  });
}

/** Shows a hidden contact again, leaving `updated_at`. */
export function unhideContact(
  db: Db,
  contactId: string,
  _actor: Actor,
  _now: Date,
): Promise<ContactChangeOutcome> {
  return changeContact(db, contactId, async (tx, row) => {
    if (!row.hiddenAt) return false;
    await tx
      .update(contacts)
      .set({ hiddenAt: null, hiddenBy: null })
      .where(eq(contacts.id, row.id));
    return true;
  });
}
