import type { Capability } from "@willy/shared";
import { type SQL, sql } from "drizzle-orm";
import { workerSessions, workers } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";

const GRACE_MS = 86_400_000;

/** The capability a worker offers for `web_search`. */
export const WEB_SEARCH: Capability = "search:web";

/** True when a session of an unrevoked worker offering the capability is live or ended within the day before `now`. */
export function offeredSql(capability: Capability, now: Date): SQL {
  const since = new Date(now.getTime() - GRACE_MS);
  return sql`EXISTS (
    SELECT 1 FROM ${workerSessions}
    JOIN ${workers} ON ${workers.id} = ${workerSessions.workerId}
    WHERE ${workers.revokedAt} IS NULL
      AND COALESCE(${workerSessions.endedAt}, ${workerSessions.expiresAt}) > ${since.toISOString()}::timestamptz
      AND ${workerSessions.capabilities} @> ARRAY[${capability}]::text[]
  )`;
}

/** True when a session of an unrevoked worker offering the capability is live or ended within the last day. */
export async function offeredWithinDay(
  db: DbOrTx,
  capability: Capability,
  now: Date,
): Promise<boolean> {
  const [row] = await db.execute<{ offered: boolean }>(
    sql`SELECT ${offeredSql(capability, now)} AS offered`,
  );
  return row?.offered === true;
}
