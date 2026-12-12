import { EmailSchema, USER_NAME_MAX, UserNameSchema } from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import type { OidcConfig } from "../config";
import type { Db } from "../db/client";
import { userIdentities, users } from "../db/schema";
import type { Tx } from "../jobs/queue";
import type { OidcClaims } from "./oidc";
import { adoptMovesBeforeAccounts, USERS_LOCK_KEY } from "./routes";
import { createSession } from "./sessions";

export type OidcRefusal = "not_allowed" | "email_taken" | "disabled" | "no_email";

export type OidcSignIn = { userId: string; token: string } | { refused: OidcRefusal };

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** The address the claims name, and whether the provider or the install vouches for it. */
function addressOf(claims: OidcClaims, rules: OidcConfig) {
  const email = text(claims.email);
  const parsed = EmailSchema.safeParse(email ?? text(claims.preferred_username));
  if (!parsed.success) return null;
  const verified = email !== undefined && claims.email_verified === true;
  return { email: parsed.data, vouched: verified || rules.trustEmail };
}

function groupsOf(claims: OidcClaims, claim: string): string[] {
  const value = claims[claim];
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((g): g is string => typeof g === "string") : [];
}

function allowed(claims: OidcClaims, rules: OidcConfig, email: string, vouched: boolean) {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (rules.allowedDomains.length > 0 && !(vouched && rules.allowedDomains.includes(domain))) {
    return false;
  }
  if (rules.allowedGroups.length === 0) return true;
  return groupsOf(claims, rules.groupsClaim).some((g) => rules.allowedGroups.includes(g));
}

const nameOf = (claims: OidcClaims, email: string): string => {
  const parsed = UserNameSchema.safeParse(claims.name);
  return parsed.success ? parsed.data : email.slice(0, USER_NAME_MAX);
};

/** Signs in the claims' identity: found by issuer and subject, else linked by a vouched email, else created. */
export async function signInWithOidc(
  db: Db,
  rules: OidcConfig,
  claims: OidcClaims,
  now: Date,
): Promise<OidcSignIn> {
  const address = addressOf(claims, rules);
  if (!address) return { refused: "no_email" };
  const { email, vouched } = address;
  if (!allowed(claims, rules, email, vouched)) return { refused: "not_allowed" };
  const identity = { issuer: claims.iss, subject: claims.sub };

  return db.transaction(async (tx): Promise<OidcSignIn> => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${USERS_LOCK_KEY})`);
    const signIn = async (userId: string) => ({
      userId,
      token: (await createSession(tx, userId, now)).token,
    });

    const [known] = await tx
      .select({ id: users.id, disabledAt: users.disabledAt })
      .from(userIdentities)
      .innerJoin(users, eq(users.id, userIdentities.userId))
      .where(
        and(
          eq(userIdentities.issuer, identity.issuer),
          eq(userIdentities.subject, identity.subject),
        ),
      );
    if (known) return known.disabledAt ? { refused: "disabled" } : signIn(known.id);

    const [byEmail] = await tx
      .select({ id: users.id, disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.email, email));
    if (byEmail) {
      if (!vouched || (await hasIdentityFrom(tx, byEmail.id, identity.issuer))) {
        return { refused: "email_taken" };
      }
      if (byEmail.disabledAt) return { refused: "disabled" };
      await tx.insert(userIdentities).values({ ...identity, userId: byEmail.id, createdAt: now });
      return signIn(byEmail.id);
    }

    const [anyUser] = await tx.select({ id: users.id }).from(users).limit(1);
    const [created] = await tx
      .insert(users)
      .values({ name: nameOf(claims, email), email, createdAt: now })
      .returning({ id: users.id });
    if (!created) throw new Error("user insert returned no row");
    await tx.insert(userIdentities).values({ ...identity, userId: created.id, createdAt: now });
    if (!anyUser) await adoptMovesBeforeAccounts(tx, created.id);
    return signIn(created.id);
  });
}

async function hasIdentityFrom(tx: Tx, userId: string, issuer: string): Promise<boolean> {
  const [row] = await tx
    .select({ userId: userIdentities.userId })
    .from(userIdentities)
    .where(and(eq(userIdentities.userId, userId), eq(userIdentities.issuer, issuer)))
    .limit(1);
  return row !== undefined;
}
