import type { NewAttachment, Upload } from "@willy/shared";
import { and, asc, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { attachments, leads } from "../db/schema";
import { LeadNotFoundError } from "../leads/errors";
import { ObjectDeleteOutcome, recordObjectDeletes } from "../metrics";
import { type ObjectStore, StoreTimeoutError } from "../storage/store";

/** How long an upload URL can write. */
export const UPLOAD_SECONDS = 600;
/** Margin past an upload URL's expiry before a deleting row may go. */
export const UPLOAD_GRACE_SECONDS = 60;

/** The object key of an attachment; never derived from the file name. */
export function objectKey(companyId: string, attachmentId: string): string {
  return `leads/${companyId.toLowerCase()}/${attachmentId.toLowerCase()}`;
}

/** Records a pending attachment for the lead and issues its upload URL. */
export async function createUpload(
  db: Db,
  store: ObjectStore,
  companyId: string,
  userId: string,
  input: NewAttachment,
  now: Date,
): Promise<Upload> {
  const id = crypto.randomUUID();
  const key = objectKey(companyId, id);
  const inserted = await db.execute<{ id: string }>(sql`
    INSERT INTO ${attachments} ("id", "company_id", "uploaded_by", "object_key", "filename",
      "content_type", "size_bytes", "created_at")
    SELECT ${id}::uuid, ${leads.companyId}, ${userId}::uuid, ${key}, ${input.filename},
      ${input.contentType}, ${input.size}, ${now.toISOString()}::timestamptz
    FROM ${leads} WHERE ${leads.companyId} = ${companyId}::uuid
    RETURNING "id"`);
  if (inserted.length === 0) throw new LeadNotFoundError(companyId);
  return {
    id,
    uploadUrl: store.presignPut(key, UPLOAD_SECONDS),
    expiresAt: new Date(now.getTime() + UPLOAD_SECONDS * 1000).toISOString(),
  };
}

/** Marks the lead's pending attachment deleting; false when there is no such pending row. */
export async function discardUpload(
  db: Db,
  companyId: string,
  attachmentId: string,
  now: Date,
): Promise<boolean> {
  const rows = await db
    .update(attachments)
    .set({ deletedAt: now })
    .where(
      and(
        eq(attachments.id, attachmentId),
        eq(attachments.companyId, companyId),
        isNull(attachments.entryId),
        isNull(attachments.deletedAt),
      ),
    )
    .returning({ id: attachments.id });
  return rows.length > 0;
}

/** Deletes the objects of the named deleting rows one at a time in the order given, stopping at a store timeout or, after the first, once `budgetMs` has passed; stamps each row tried and removes each whose object went and whose upload URL has expired. */
export async function purgeAttachments(
  db: Db,
  store: ObjectStore,
  ids: string[],
  now: Date,
  opts: { budgetMs?: number } = {},
): Promise<{ deleted: number; failed: number }> {
  if (ids.length === 0) return { deleted: 0, failed: 0 };
  const deadline = performance.now() + (opts.budgetMs ?? Number.POSITIVE_INFINITY);
  const rows = await db
    .select({ id: attachments.id, key: attachments.objectKey })
    .from(attachments)
    .where(and(inArray(attachments.id, ids), isNotNull(attachments.deletedAt)));
  const keys = new Map(rows.map((row) => [row.id, row.key]));
  const tried: string[] = [];
  const gone: string[] = [];
  for (const id of new Set(ids.map((id) => id.toLowerCase()))) {
    const key = keys.get(id);
    if (key === undefined) continue;
    if (tried.length > 0 && performance.now() >= deadline) break;
    tried.push(id);
    try {
      await store.delete(key);
      gone.push(id);
    } catch (err) {
      if (err instanceof StoreTimeoutError) break;
    }
  }
  if (tried.length === 0) return { deleted: 0, failed: 0 };
  const stamped = lockDeleting(db, tried);
  await db
    .with(stamped)
    .update(attachments)
    .set({ purgeAttemptedAt: now })
    .where(inArray(attachments.id, db.select({ id: stamped.id }).from(stamped)));
  if (gone.length > 0) {
    const windowEnd = sql`${attachments.createdAt} + make_interval(secs => ${UPLOAD_SECONDS + UPLOAD_GRACE_SECONDS})`;
    const removable = lockDeleting(db, gone, sql`${windowEnd} < ${now.toISOString()}::timestamptz`);
    await db
      .with(removable)
      .delete(attachments)
      .where(inArray(attachments.id, db.select({ id: removable.id }).from(removable)));
  }
  const failed = tried.length - gone.length;
  recordObjectDeletes(ObjectDeleteOutcome.Deleted, gone.length);
  recordObjectDeletes(ObjectDeleteOutcome.Failed, failed);
  return { deleted: gone.length, failed };
}

/** The named deleting rows that also match `extra`, locked in id order. */
function lockDeleting(db: Db, ids: string[], extra?: SQL) {
  return db.$with("locked").as(
    db
      .select({ id: attachments.id })
      .from(attachments)
      .where(and(inArray(attachments.id, ids), isNotNull(attachments.deletedAt), extra))
      .orderBy(asc(attachments.id))
      .for("update"),
  );
}
