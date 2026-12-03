import { and, asc, inArray, isNotNull, isNull, lte, type SQL } from "drizzle-orm";
import type { Db } from "../db/client";
import { issues } from "../db/schema";
import { touch } from "../live/touch";

const DAY_MS = 86_400_000;
const AUTO_RESOLVE_DAYS = 14;
const DELETE_AFTER_RESOLVED_DAYS = 30;

const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);

/** Resolves open issues quiet for 14 days and deletes issues resolved 30 days ago, locking rows in id order and skipping rows a recording holds. */
export async function sweepIssues(
  db: Db,
  now: Date,
): Promise<{ resolved: number; deleted: number }> {
  const lockable = (where: SQL | undefined) =>
    and(
      inArray(
        issues.id,
        db
          .select({ id: issues.id })
          .from(issues)
          .where(where)
          .orderBy(asc(issues.id))
          .for("update", { skipLocked: true }),
      ),
      where,
    );
  const quiet = and(
    isNull(issues.resolvedAt),
    lte(issues.lastSeenAt, daysBefore(now, AUTO_RESOLVE_DAYS)),
  );
  const resolved = await db
    .update(issues)
    .set({ resolvedAt: now })
    .where(lockable(quiet))
    .returning({ id: issues.id });
  const expired = and(
    isNotNull(issues.resolvedAt),
    lte(issues.resolvedAt, daysBefore(now, DELETE_AFTER_RESOLVED_DAYS)),
  );
  const deleted = await db.delete(issues).where(lockable(expired)).returning({ id: issues.id });
  if (resolved.length > 0 || deleted.length > 0) touch(db, { kind: "issues" });
  return { resolved: resolved.length, deleted: deleted.length };
}
