import { type SQL, sql } from "drizzle-orm";
import { workerSessions, workers } from "../db/schema";

const at = (now: Date) => sql`${now.toISOString()}::timestamptz`;

/** A session not ended or expired at `now`, whatever its token. */
export const sessionOpen = (now: Date): SQL =>
  sql`${workerSessions.endedAt} IS NULL AND ${workerSessions.expiresAt} > ${at(now)}`;

/** A session not ended or expired at `now`, of a token not revoked; the query joins `workers`. */
export const liveSession = (now: Date): SQL =>
  sql`${sessionOpen(now)} AND ${workers.revokedAt} IS NULL`;
