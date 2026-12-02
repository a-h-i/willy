import type { NewAttachment, Upload } from "@willy/shared";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { attachments, leads } from "../db/schema";
import { LeadNotFoundError } from "../leads/errors";
import type { ObjectStore } from "../storage/store";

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

/** Deletes the objects of the named deleting rows and removes each row whose object went and whose upload URL has expired. */
export async function purgeAttachments(
  db: Db,
  store: ObjectStore,
  ids: string[],
  now: Date,
): Promise<{ deleted: number; failed: number }> {
  if (ids.length === 0) return { deleted: 0, failed: 0 };
  const rows = await db
    .select({ id: attachments.id, key: attachments.objectKey })
    .from(attachments)
    .where(and(inArray(attachments.id, ids), isNotNull(attachments.deletedAt)));
  if (rows.length === 0) return { deleted: 0, failed: 0 };
  const outcomes = await Promise.allSettled(rows.map((row) => store.delete(row.key)));
  const gone = rows.filter((_, i) => outcomes[i]?.status === "fulfilled").map((row) => row.id);
  await db
    .update(attachments)
    .set({ purgeAttemptedAt: now })
    .where(
      inArray(
        attachments.id,
        rows.map((row) => row.id),
      ),
    );
  if (gone.length > 0) {
    const windowEnd = sql`${attachments.createdAt} + make_interval(secs => ${UPLOAD_SECONDS + UPLOAD_GRACE_SECONDS})`;
    await db
      .delete(attachments)
      .where(
        and(
          inArray(attachments.id, gone),
          isNotNull(attachments.deletedAt),
          sql`${windowEnd} < ${now.toISOString()}::timestamptz`,
        ),
      );
  }
  return { deleted: gone.length, failed: rows.length - gone.length };
}
