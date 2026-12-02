import { EmailSchema } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import { defaultPasswords, type PasswordCost } from "../auth/passwords";
import { USERS_LOCK_KEY } from "../auth/routes";
import { deleteUserSessions } from "../auth/sessions";
import { loadConfig } from "../config";
import { createDb, type Db } from "../db/client";
import { users } from "../db/schema";

/** 15 random bytes as 20 base64url characters. */
const randomPassword = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(15))).toString("base64url");

/** Why a password was not set. */
export type PasswordRefusal = "unknown_email" | "disabled";

const REFUSALS: Record<PasswordRefusal, string> = {
  unknown_email: "no user has that email",
  disabled: "that user is disabled; a teammate must enable them first",
};

/** Sets a random password for an enabled user with `email`, ends their sessions and returns it. */
export async function resetUserPassword(
  db: Db,
  email: string,
  cost?: PasswordCost,
): Promise<{ password: string } | { refused: PasswordRefusal }> {
  const parsed = EmailSchema.safeParse(email);
  if (!parsed.success) return { refused: "unknown_email" };
  const password = randomPassword();
  const passwordHash = await defaultPasswords.hashPassword(password, cost);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${USERS_LOCK_KEY})`);
    const [user] = await tx
      .select({ id: users.id, disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.email, parsed.data));
    if (!user) return { refused: "unknown_email" as const };
    if (user.disabledAt) return { refused: "disabled" as const };
    await tx.update(users).set({ passwordHash }).where(eq(users.id, user.id));
    await deleteUserSessions(tx, user.id);
    return { password };
  });
}

if (import.meta.main) {
  const email = process.argv.slice(2).find((arg) => arg !== "--");
  if (!email) {
    console.error("usage: bun run user:password -- <email>");
    process.exit(1);
  }
  const db = createDb(loadConfig().databaseUrl);
  const result = await resetUserPassword(db, email);
  if ("refused" in result) {
    console.error(REFUSALS[result.refused]);
    process.exit(1);
  }
  console.log(result.password);
  process.exit(0);
}
