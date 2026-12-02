import { and, eq, gt, isNull, lte, ne } from "drizzle-orm";
import type { Db } from "../db/client";
import { sessions, users } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";

export const SESSION_SECONDS = 2_592_000;
export const SESSION_REFRESH_MS = 3_600_000;

/** The session cookie's name; `__Host-` keeps a sibling subdomain from setting it. */
export const sessionCookieName = (secure: boolean) =>
  secure ? "__Host-willy_session" : "willy_session";

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  leadsLookedAt: Date | null;
}

const expiryFrom = (now: Date) => new Date(now.getTime() + SESSION_SECONDS * 1000);

/** The SHA-256 a session token is stored as. */
export const hashToken = (token: string) =>
  new Bun.CryptoHasher("sha256").update(token).digest("hex");

/** Creates a session for the user; only the token's SHA-256 is stored. */
export async function createSession(
  db: DbOrTx,
  userId: string,
  now: Date,
): Promise<{ token: string; sessionId: string }> {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const [row] = await db
    .insert(sessions)
    .values({
      tokenHash: hashToken(token),
      userId,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: expiryFrom(now),
    })
    .returning({ id: sessions.id });
  if (!row) throw new Error("session insert returned no row");
  return { token, sessionId: row.id };
}

/** The live session of an enabled user owning the token, refreshed when last seen over an hour ago; null otherwise. */
export async function resolveSession(
  db: Db,
  token: string,
  now: Date,
): Promise<{ sessionId: string; user: SessionUser; refreshed: boolean } | null> {
  const [row] = await db
    .select({
      sessionId: sessions.id,
      lastSeenAt: sessions.lastSeenAt,
      id: users.id,
      name: users.name,
      email: users.email,
      leadsLookedAt: users.leadsLookedAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.tokenHash, hashToken(token)),
        gt(sessions.expiresAt, now),
        isNull(users.disabledAt),
      ),
    );
  if (!row) return null;
  const { sessionId, lastSeenAt, ...user } = row;
  const refreshed = now.getTime() - lastSeenAt.getTime() > SESSION_REFRESH_MS;
  if (refreshed) {
    await db
      .update(sessions)
      .set({ lastSeenAt: now, expiresAt: expiryFrom(now) })
      .where(eq(sessions.id, sessionId));
  }
  return { sessionId, user, refreshed };
}

export async function deleteSession(db: DbOrTx, sessionId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, sessionId));
}

/** Deletes the session the token names, if any, and returns its user's id. */
export async function deleteSessionByToken(db: DbOrTx, token: string): Promise<string | null> {
  const [row] = await db
    .delete(sessions)
    .where(eq(sessions.tokenHash, hashToken(token)))
    .returning({ userId: sessions.userId });
  return row?.userId ?? null;
}

export async function deleteUserSessions(
  db: DbOrTx,
  userId: string,
  exceptSessionId?: string,
): Promise<void> {
  await db
    .delete(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        exceptSessionId === undefined ? undefined : ne(sessions.id, exceptSessionId),
      ),
    );
}

/** Deletes every session expired at `now` and returns how many went. */
export async function sweepSessions(db: Db, now: Date): Promise<number> {
  const gone = await db
    .delete(sessions)
    .where(lte(sessions.expiresAt, now))
    .returning({ id: sessions.id });
  return gone.length;
}
