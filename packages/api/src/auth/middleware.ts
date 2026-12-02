import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import type { Db } from "../db/client";
import type { SessionEnv } from "../http";
import { resolveSession, SESSION_SECONDS, sessionCookieName } from "./sessions";

const cookieOptions = (secure: boolean, maxAge: number) =>
  ({ httpOnly: true, sameSite: "Lax", path: "/", maxAge, secure }) as const;

export function setSessionCookie(c: Context, token: string, secure: boolean): void {
  setCookie(c, sessionCookieName(secure), token, cookieOptions(secure, SESSION_SECONDS));
}

export function clearSessionCookie(c: Context, secure: boolean): void {
  setCookie(c, sessionCookieName(secure), "", cookieOptions(secure, 0));
}

/** The session token the request's cookie carries, if any. */
export const sessionToken = (c: Context, secure: boolean): string | undefined =>
  getCookie(c, sessionCookieName(secure)) || undefined;

/** Refuses requests without a live session with 401 and sets `c.var.user` and `c.var.sessionId`. */
export function sessionAuth(db: Db, now: () => Date, secure: boolean) {
  return createMiddleware<SessionEnv>(async (c, next) => {
    const token = sessionToken(c, secure);
    const session = token ? await resolveSession(db, token, now()) : null;
    if (!token || !session) return c.json({ error: "unauthorized" }, 401);
    c.set("user", session.user);
    c.set("sessionId", session.sessionId);
    if (session.refreshed) setSessionCookie(c, token, secure);
    await next();
  });
}
