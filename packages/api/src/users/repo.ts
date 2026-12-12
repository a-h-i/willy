import type { NewUserPasswordOptional, User, UserPage } from "@willy/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { defaultPasswords, type PasswordCost, type PasswordWork } from "../auth/passwords";
import { USERS_LOCK_KEY } from "../auth/routes";
import { createSession, deleteUserSessions } from "../auth/sessions";
import type { Db } from "../db/client";
import { users } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { cursorDatetime, decodeCursor, takePage } from "../pagination";
import { revokeUserMcpTokens } from "./mcp-tokens";

/** The acting user no longer exists or was disabled. */
export class ActorGoneError extends Error {
  constructor() {
    super("acting user is gone or disabled");
  }
}

export class EmailTakenError extends Error {
  constructor() {
    super("email taken");
  }
}

/** A user tried to disable, enable or reset themselves. */
export class SelfError extends Error {
  constructor() {
    super("cannot act on yourself");
  }
}

export class UserNotFoundError extends Error {
  constructor() {
    super("user not found");
  }
}

export class WrongPasswordError extends Error {
  constructor() {
    super("wrong password");
  }
}

const USERS = "users";
const UserShape = z.tuple([cursorDatetime, z.uuid()]);

const userColumns = {
  id: users.id,
  name: users.name,
  email: users.email,
  createdAt: users.createdAt,
  disabledAt: users.disabledAt,
};

type UserRow = {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
  disabledAt: Date | null;
};

const toUser = (row: UserRow, actorId: string): User => ({
  id: row.id,
  name: row.name,
  email: row.email,
  createdAt: row.createdAt.toISOString(),
  disabledAt: row.disabledAt?.toISOString() ?? null,
  you: row.id === actorId,
});

/** Locks user administration, then runs `work` with the acting user's password hash; throws `ActorGoneError` when the actor is missing or disabled. */
function asActor<T>(
  db: Db,
  actorId: string,
  work: (tx: Tx, actor: { passwordHash: string | null }) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${USERS_LOCK_KEY})`);
    const [actor] = await tx
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(and(eq(users.id, actorId), isNull(users.disabledAt)));
    if (!actor) throw new ActorGoneError();
    return work(tx, actor);
  });
}

/** The target's id as stored; throws `UserNotFoundError` when missing and `SelfError` when it is the actor. */
async function otherUser(tx: Tx, actorId: string, targetId: string): Promise<string> {
  const [target] = await tx.select({ id: users.id }).from(users).where(eq(users.id, targetId));
  if (!target) throw new UserNotFoundError();
  if (target.id === actorId) throw new SelfError();
  return target.id;
}

/** Every user, oldest first, a page at a time. */
export async function listUsers(
  db: DbOrTx,
  q: { cursor?: string; limit: number },
  actorId: string,
): Promise<UserPage> {
  const after = q.cursor
    ? (() => {
        const [at, id] = decodeCursor(USERS, q.cursor, UserShape);
        return sql`(${users.createdAt}, ${users.id}) > (${at}::timestamptz, ${id}::uuid)`;
      })()
    : undefined;
  const rows = await db
    .select(userColumns)
    .from(users)
    .where(after)
    .orderBy(users.createdAt, users.id)
    .limit(q.limit + 1);
  const { items, nextCursor } = takePage(rows, q.limit, USERS, (r) => [
    r.createdAt.toISOString(),
    r.id,
  ]);
  return { items: items.map((r) => toUser(r, actorId)), nextCursor };
}

/** Adds a user created by the actor, without a password hash when no password is given. */
export async function addUser(
  db: Db,
  actorId: string,
  input: NewUserPasswordOptional,
  now: Date,
  cost?: PasswordCost,
  passwords: PasswordWork = defaultPasswords,
): Promise<User> {
  const passwordHash =
    input.password === undefined ? null : await passwords.hashPassword(input.password, cost);
  return asActor(db, actorId, async (tx) => {
    const [row] = await tx
      .insert(users)
      .values({
        name: input.name,
        email: input.email,
        passwordHash,
        createdAt: now,
        createdBy: actorId,
      })
      .onConflictDoNothing({ target: users.email })
      .returning(userColumns);
    if (!row) throw new EmailTakenError();
    return toUser(row, actorId);
  });
}

/** Disables or enables another user; disabling ends their sessions and revokes their MCP tokens. */
export async function setDisabled(
  db: Db,
  actorId: string,
  targetId: string,
  disabled: boolean,
  now: Date,
): Promise<void> {
  await asActor(db, actorId, async (tx) => {
    const id = await otherUser(tx, actorId, targetId);
    await tx
      .update(users)
      .set({
        disabledAt: disabled
          ? sql`coalesce(${users.disabledAt}, ${now.toISOString()}::timestamptz)`
          : null,
      })
      .where(eq(users.id, id));
    if (disabled) {
      await deleteUserSessions(tx, id);
      await revokeUserMcpTokens(tx, id, now);
    }
  });
}

/** Sets another user's password and ends their sessions. */
export async function resetPassword(
  db: Db,
  actorId: string,
  targetId: string,
  password: string,
  cost?: PasswordCost,
  passwords: PasswordWork = defaultPasswords,
): Promise<void> {
  const passwordHash = await passwords.hashPassword(password, cost);
  await asActor(db, actorId, async (tx) => {
    const id = await otherUser(tx, actorId, targetId);
    await tx.update(users).set({ passwordHash }).where(eq(users.id, id));
    await deleteUserSessions(tx, id);
  });
}

/** Changes the actor's own password, ends all their sessions and returns the token of a new one. */
export async function changeOwnPassword(
  db: Db,
  actorId: string,
  current: string,
  next: string,
  now: Date,
  cost?: PasswordCost,
  passwords: PasswordWork = defaultPasswords,
): Promise<{ token: string }> {
  const [actor] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, actorId));
  if (!actor) throw new ActorGoneError();
  if (!actor.passwordHash || !(await passwords.verifyPassword(current, actor.passwordHash))) {
    throw new WrongPasswordError();
  }
  const passwordHash = await passwords.hashPassword(next, cost);
  return asActor(db, actorId, async (tx, locked) => {
    if (locked.passwordHash !== actor.passwordHash) throw new WrongPasswordError();
    await tx.update(users).set({ passwordHash }).where(eq(users.id, actorId));
    await deleteUserSessions(tx, actorId);
    const { token } = await createSession(tx, actorId, now);
    return { token };
  });
}

/** Stores when the user last looked at the leads, keeping the later of the stored and given times. */
export async function lookedAt(db: Db, userId: string, at: Date): Promise<void> {
  await db
    .update(users)
    .set({ leadsLookedAt: sql`greatest(${users.leadsLookedAt}, ${at.toISOString()}::timestamptz)` })
    .where(eq(users.id, userId));
}
