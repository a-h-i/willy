import { and, asc, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { attachments } from "../db/schema";
import type { IssueRecorder } from "../issues/record";
import type { ObjectStore } from "../storage/store";
import { purgeAttachments, UPLOAD_GRACE_SECONDS, UPLOAD_SECONDS } from "./attachments";

/** How long a pending upload may wait for its entry. */
export const PENDING_UPLOAD_MS = 86_400_000;
/** The most deleting rows one sweep purges. */
export const SWEEP_BATCH = 100;
/** How long one sweep keeps starting object deletes. */
export const SWEEP_BUDGET_MS = 20_000;

const RETRY_AFTER_SECONDS = 60;

/** Marks pending uploads older than a day deleting, then purges up to a batch of deleting rows, least recently tried first, within a time budget. */
export async function sweepAttachments(
  db: Db,
  store: ObjectStore | null,
  now: Date,
  issues: IssueRecorder,
  opts: { budgetMs?: number } = {},
): Promise<{ deleted: number; failed: number }> {
  if (!store) return { deleted: 0, failed: 0 };
  await markAbandoned(db, now);
  const at = sql`${now.toISOString()}::timestamptz`;
  const triedRecently = sql`${attachments.purgeAttemptedAt} > ${at} - make_interval(secs => ${RETRY_AFTER_SECONDS})`;
  const inWindow = sql`${attachments.createdAt} + make_interval(secs => ${UPLOAD_SECONDS + UPLOAD_GRACE_SECONDS}) >= ${at}`;
  const due = await db
    .select({ id: attachments.id })
    .from(attachments)
    .where(
      and(
        isNotNull(attachments.deletedAt),
        sql`NOT (coalesce(${triedRecently}, false) AND ${inWindow})`,
      ),
    )
    .orderBy(
      sql`${attachments.purgeAttemptedAt} ASC NULLS FIRST`,
      asc(attachments.createdAt),
      asc(attachments.id),
    )
    .limit(SWEEP_BATCH);
  const result = await purgeAttachments(
    db,
    store,
    due.map((row) => row.id),
    now,
    { budgetMs: opts.budgetMs ?? SWEEP_BUDGET_MS },
  );
  if (result.failed > 0) {
    await issues.record({
      level: "error",
      source: "api",
      kind: "sweep:attachments",
      message: `could not delete ${result.failed} objects`,
      count: result.failed,
    });
  }
  return result;
}

/** Marks pending rows created over a day before `now` deleting, skipping rows another transaction holds. */
async function markAbandoned(db: Db, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - PENDING_UPLOAD_MS);
  const abandoned = db.$with("abandoned").as(
    db
      .select({ id: attachments.id })
      .from(attachments)
      .where(
        and(
          isNull(attachments.entryId),
          isNull(attachments.deletedAt),
          sql`${attachments.createdAt} < ${cutoff.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(asc(attachments.id))
      .for("update", { skipLocked: true }),
  );
  await db
    .with(abandoned)
    .update(attachments)
    .set({ deletedAt: now })
    .where(inArray(attachments.id, db.select({ id: abandoned.id }).from(abandoned)));
}
