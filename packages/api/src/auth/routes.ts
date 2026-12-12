import { createRoute, z } from "@hono/zod-openapi";
import {
  AuthStatusSchema,
  LoginRequestSchema,
  type Me,
  MeSchema,
  SetupRequestSchema,
} from "@willy/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Db } from "../db/client";
import { leadTransitions, users } from "../db/schema";
import { type AppEnv, ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import type { Tx } from "../jobs/queue";
import { clearLiveCookie } from "../live/token-routes";
import { recordSignIn, SignInOutcome } from "../metrics";
import { clearSessionCookie, sessionToken, setSessionCookie } from "./middleware";
import {
  defaultPasswords,
  PasswordBusyError,
  type PasswordCost,
  type PasswordWork,
} from "./passwords";
import { createSession, deleteSessionByToken, resolveSession, type SessionUser } from "./sessions";
import { sameCode } from "./setup-code";
import type { SignInThrottle } from "./throttle";

/** The advisory lock every change to the set of users or their access takes first. */
export const USERS_LOCK_KEY = 7_340_052;

/** How long a request refused for busy password work is told to wait. */
export const BUSY_RETRY_SECONDS = 1;

const TooManyAttemptsSchema = z.object({
  error: z.literal("too_many_attempts"),
  retryAfterSeconds: z.number().int(),
});

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});

const meResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: MeSchema } },
});

export const tooManyAttemptsResponse = {
  description: "Too many attempts for this email, or too many sign-ins at once",
  content: { "application/json": { schema: TooManyAttemptsSchema } },
};

const statusRoute = createRoute({
  method: "get",
  path: "/auth/status",
  responses: {
    200: {
      description: "Whether setup is needed, how people sign in, and the signed-in user if any",
      content: { "application/json": { schema: AuthStatusSchema } },
    },
  },
});

const setupRoute = createRoute({
  method: "post",
  path: "/auth/setup",
  request: {
    body: { content: { "application/json": { schema: SetupRequestSchema } }, required: true },
  },
  responses: {
    201: meResponse("The first user, signed in"),
    400: invalidRequestResponse,
    403: errorResponse("Wrong setup code, or password sign-in is off"),
    409: errorResponse("A user already exists"),
    429: tooManyAttemptsResponse,
  },
});

const loginRoute = createRoute({
  method: "post",
  path: "/auth/login",
  request: {
    body: { content: { "application/json": { schema: LoginRequestSchema } }, required: true },
  },
  responses: {
    200: meResponse("Signed in"),
    400: invalidRequestResponse,
    401: errorResponse("Unknown email, wrong password or disabled user"),
    403: errorResponse("Password sign-in is off"),
    429: tooManyAttemptsResponse,
  },
});

const logoutRoute = createRoute({
  method: "post",
  path: "/auth/logout",
  responses: { 204: { description: "Signed out; the session and NATS cookies are cleared" } },
});

const toMe = (user: SessionUser): Me => ({
  id: user.id,
  name: user.name,
  email: user.email,
  leadsLookedAt: user.leadsLookedAt?.toISOString() ?? null,
});

/** Hands the first user the lead moves people made before willy had accounts. */
export async function adoptMovesBeforeAccounts(tx: Tx, userId: string): Promise<void> {
  await tx
    .update(leadTransitions)
    .set({ userId })
    .where(and(eq(leadTransitions.actor, "user"), isNull(leadTransitions.userId)));
}

/** Creates the first user and their session, handing them the user moves made before accounts; null when a user already exists. */
export async function createFirstUser(
  db: Db,
  input: { name: string; email: string; passwordHash: string },
  now: Date,
): Promise<{ user: SessionUser; token: string } | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${USERS_LOCK_KEY})`);
    const [existing] = await tx.select({ id: users.id }).from(users).limit(1);
    if (existing) return null;
    const [user] = await tx
      .insert(users)
      .values({ ...input, createdAt: now })
      .returning({
        id: users.id,
        name: users.name,
        email: users.email,
        leadsLookedAt: users.leadsLookedAt,
      });
    if (!user) throw new Error("user insert returned no row");
    await adoptMovesBeforeAccounts(tx, user.id);
    const { token } = await createSession(tx, user.id, now);
    return { user, token };
  });
}

/** Creates a session while holding the user's row, when they are enabled and their hash is still `passwordHash`; null otherwise. */
async function createSessionIfUnchanged(
  db: Db,
  userId: string,
  passwordHash: string,
  now: Date,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(eq(users.id, userId), eq(users.passwordHash, passwordHash), isNull(users.disabledAt)),
      )
      .for("share");
    if (!current) return null;
    const { token } = await createSession(tx, userId, now);
    return token;
  });
}

export interface AuthDeps {
  setupCode: string;
  passwordCost?: PasswordCost;
  passwords?: PasswordWork;
  throttle: SignInThrottle;
  secure: boolean;
  webOrigin: string;
  attachments: boolean;
  passwordLogin: boolean;
  oidcName: string | null;
}

/** Setup, sign-in, sign-out and the session status; none of them needs a session. */
export function authRoutes(
  db: Db,
  now: () => Date = () => new Date(),
  {
    setupCode,
    passwordCost,
    passwords = defaultPasswords,
    throttle,
    secure,
    webOrigin,
    attachments,
    passwordLogin,
    oidcName,
  }: AuthDeps,
) {
  passwords.prepareBurn(passwordCost);

  const busy = (c: Context<AppEnv>, failed: "setup failed" | "sign-in failed") => {
    c.var.log.warn({ reason: "busy" }, failed);
    return c.json(
      { error: "too_many_attempts" as const, retryAfterSeconds: BUSY_RETRY_SECONDS },
      429,
    );
  };

  /** Ends the session a presented cookie names, then issues a new one. */
  const replaceSession = async (c: Context<AppEnv>, token: string) => {
    const older = sessionToken(c, secure);
    if (older) await deleteSessionByToken(db, older);
    setSessionCookie(c, token, secure);
  };

  return newRouter<AppEnv>()
    .openapi(statusRoute, async (c) => {
      const [anyUser] = await db.select({ id: users.id }).from(users).limit(1);
      const token = sessionToken(c, secure);
      const session = token ? await resolveSession(db, token, now()) : null;
      if (token && session?.refreshed) setSessionCookie(c, token, secure);
      return c.json(
        {
          setupRequired: !anyUser && passwordLogin,
          attachments,
          oidc: oidcName === null ? null : { name: oidcName },
          passwordLogin,
          user: session ? toMe(session.user) : null,
        },
        200,
      );
    })

    .openapi(setupRoute, async (c) => {
      if (!passwordLogin) return c.json({ error: "password_login_off" }, 403);
      const { code, name, email, password } = c.req.valid("json");
      if (!sameCode(code, setupCode)) return c.json({ error: "bad_setup_code" }, 403);
      const [anyUser] = await db.select({ id: users.id }).from(users).limit(1);
      if (anyUser) return c.json({ error: "already_set_up" }, 409);
      let passwordHash: string;
      try {
        passwordHash = await passwords.hashPassword(password, passwordCost);
      } catch (err) {
        if (err instanceof PasswordBusyError) return busy(c, "setup failed");
        throw err;
      }
      const created = await createFirstUser(db, { name, email, passwordHash }, now());
      if (!created) return c.json({ error: "already_set_up" }, 409);
      await replaceSession(c, created.token);
      c.var.log.info({ userId: created.user.id }, "setup complete");
      return c.json(toMe(created.user), 201);
    })

    .openapi(loginRoute, async (c) => {
      if (!passwordLogin) return c.json({ error: "password_login_off" }, 403);
      const { email, password } = c.req.valid("json");
      const at = now();
      const retryAfterSeconds = throttle.retryAfterSeconds(email, at);
      if (retryAfterSeconds > 0) {
        recordSignIn(SignInOutcome.Throttled);
        c.var.log.warn({ reason: "throttled" }, "sign-in failed");
        return c.json({ error: "too_many_attempts" as const, retryAfterSeconds }, 429);
      }
      const [user] = await db.select().from(users).where(eq(users.email, email));
      let valid: boolean;
      try {
        if (user?.passwordHash) valid = await passwords.verifyPassword(password, user.passwordHash);
        else {
          await passwords.burnVerify(password, passwordCost);
          valid = false;
        }
      } catch (err) {
        if (err instanceof PasswordBusyError) {
          recordSignIn(SignInOutcome.Busy);
          return busy(c, "sign-in failed");
        }
        throw err;
      }
      const token =
        user?.passwordHash && valid && !user.disabledAt
          ? await createSessionIfUnchanged(db, user.id, user.passwordHash, at)
          : null;
      if (!user || !token) {
        recordSignIn(SignInOutcome.Invalid);
        throttle.failed(email, at);
        c.var.log.warn({ reason: "invalid" }, "sign-in failed");
        return c.json({ error: "invalid_credentials" }, 401);
      }
      recordSignIn(SignInOutcome.Success);
      throttle.succeeded(email);
      await replaceSession(c, token);
      c.var.log.info({ userId: user.id }, "signed in");
      return c.json(toMe(user), 200);
    })

    .openapi(logoutRoute, async (c) => {
      const token = sessionToken(c, secure);
      const userId = token ? await deleteSessionByToken(db, token) : null;
      clearSessionCookie(c, secure);
      clearLiveCookie(c, webOrigin);
      if (userId) c.var.log.info({ userId }, "signed out");
      return c.body(null, 204);
    });
}
