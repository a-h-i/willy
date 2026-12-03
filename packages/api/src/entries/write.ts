import {
  type Attachment,
  type Entry,
  MAX_ATTACHMENT_BYTES,
  type NewEntry,
  presentAttachment,
} from "@willy/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { attachments, leadEntries, leads } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { LeadNotFoundError } from "../leads/errors";
import { touch } from "../live/touch";
import { type ObjectStore, StoreUnavailableError } from "../storage/store";

/** An attachment id that is not a pending upload of this lead. */
export class UnknownAttachmentError extends Error {}
/** A named upload whose object is not in the store yet. */
export class UploadIncompleteError extends Error {}
/** Stored objects whose size is not the declared one; `ids` are now deleting. */
export class SizeMismatchError extends Error {
  constructor(readonly ids: string[]) {
    super("attachment size mismatch");
  }
}
/** The request needs the object store and there is none, or it did not answer. */
export class StorageUnavailableError extends Error {}

type AttachmentRow = typeof attachments.$inferSelect;

/** The attachment as the API shows it. */
export function toAttachment(row: AttachmentRow): Attachment {
  const { preview, inline } = presentAttachment(row.contentType);
  return {
    id: row.id,
    entryId: row.entryId,
    filename: row.filename,
    contentType: row.contentType,
    size: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
    preview,
    inline,
  };
}

const attachable = (companyId: string) =>
  and(
    eq(attachments.companyId, companyId),
    isNull(attachments.entryId),
    isNull(attachments.deletedAt),
  );

/** Checks every named upload's stored object against its declared size; a mismatching row is marked deleting under the company lock. */
async function checkObjects(
  db: Db,
  store: ObjectStore,
  companyId: string,
  rows: AttachmentRow[],
  now: Date,
): Promise<void> {
  const stats = await Promise.allSettled(rows.map((row) => store.stat(row.objectKey)));
  const mismatched = rows
    .filter((row, i) => {
      const stat = stats[i];
      if (stat?.status !== "fulfilled" || stat.value === null) return false;
      return stat.value.size !== row.sizeBytes || stat.value.size > MAX_ATTACHMENT_BYTES;
    })
    .map((row) => row.id);
  if (mismatched.length > 0) {
    const marked = await db.transaction(async (tx) => {
      await lockCompany(tx, companyId);
      return tx
        .update(attachments)
        .set({ deletedAt: now })
        .where(and(inArray(attachments.id, mismatched), attachable(companyId)))
        .returning({ id: attachments.id });
    });
    throw new SizeMismatchError(marked.map((row) => row.id));
  }
  for (const stat of stats) {
    if (stat.status === "rejected") {
      if (stat.reason instanceof StoreUnavailableError) {
        throw new StorageUnavailableError("object store unavailable", { cause: stat.reason });
      }
      throw stat.reason;
    }
  }
  if (stats.some((stat) => stat.status === "fulfilled" && stat.value === null)) {
    throw new UploadIncompleteError("upload incomplete");
  }
}

/** Records that the lead's log item, its card and the lead changed. */
function touchEntry(tx: Tx, companyId: string, entryId: string): void {
  touch(tx, { kind: "leadLog", companyId, itemId: entryId });
  touch(tx, { kind: "card", companyId });
  touch(tx, { kind: "lead", companyId });
}

/** Locks the company row and requires its lead row. */
async function lockLead(tx: Tx, companyId: string): Promise<void> {
  await lockCompany(tx, companyId);
  const [row] = await tx
    .select({ lead: leads.companyId })
    .from(leads)
    .where(eq(leads.companyId, companyId));
  if (!row) throw new LeadNotFoundError(companyId);
}

/** Writes an entry by `user` and attaches its uploads, whose objects must be in the store at their declared sizes. */
export async function createEntry(
  db: Db,
  store: ObjectStore | null,
  companyId: string,
  user: { id: string; name: string },
  input: NewEntry,
  now: Date,
): Promise<Entry> {
  const ids = input.attachmentIds;
  if (ids.length > 0) {
    if (!store) throw new StorageUnavailableError("no object store");
    const rows = await db
      .select()
      .from(attachments)
      .where(and(inArray(attachments.id, ids), attachable(companyId)));
    if (rows.length !== ids.length) throw new UnknownAttachmentError("unknown attachment");
    await checkObjects(db, store, companyId, rows, now);
  }
  return db.transaction(async (tx) => {
    await lockLead(tx, companyId);
    const [written] = await tx
      .insert(leadEntries)
      .values({ companyId, userId: user.id, text: input.text, createdAt: now })
      .returning();
    if (!written) throw new Error("entry insert returned no row");
    let attached: AttachmentRow[] = [];
    if (ids.length > 0) {
      attached = await tx
        .update(attachments)
        .set({ entryId: written.id })
        .where(and(inArray(attachments.id, ids), attachable(companyId)))
        .returning();
      if (attached.length !== ids.length) throw new UnknownAttachmentError("unknown attachment");
    }
    await tx
      .update(leads)
      .set({ lastEntryAt: sql`greatest(${leads.lastEntryAt}, ${now.toISOString()}::timestamptz)` })
      .where(eq(leads.companyId, companyId));
    touchEntry(tx, companyId, written.id);
    attached.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
    );
    return {
      id: written.id,
      text: written.text,
      author: { id: user.id, name: user.name },
      createdAt: written.createdAt.toISOString(),
      attachments: attached.map(toAttachment),
    };
  });
}

/** Deletes the lead's entry and marks its attachments deleting; the marked ids, or null when the lead has no such entry. */
export async function deleteEntry(
  db: Db,
  companyId: string,
  entryId: string,
  now: Date,
): Promise<string[] | null> {
  return db.transaction(async (tx) => {
    if (!(await lockCompany(tx, companyId))) return null;
    const ofEntry = tx
      .select({ id: leadEntries.id })
      .from(leadEntries)
      .where(and(eq(leadEntries.id, entryId), eq(leadEntries.companyId, companyId)));
    const marked = await tx
      .update(attachments)
      .set({
        deletedAt: sql`coalesce(${attachments.deletedAt}, ${now.toISOString()}::timestamptz)`,
      })
      .where(inArray(attachments.entryId, ofEntry))
      .returning({ id: attachments.id });
    const removed = await tx
      .delete(leadEntries)
      .where(and(eq(leadEntries.id, entryId), eq(leadEntries.companyId, companyId)))
      .returning({ id: leadEntries.id });
    if (removed.length === 0) return null;
    await tx
      .update(leads)
      .set({
        lastEntryAt: sql`(SELECT max(${leadEntries.createdAt}) FROM ${leadEntries} WHERE ${leadEntries.companyId} = ${companyId}::uuid)`,
      })
      .where(eq(leads.companyId, companyId));
    touchEntry(tx, companyId, entryId);
    return marked.map((row) => row.id);
  });
}
