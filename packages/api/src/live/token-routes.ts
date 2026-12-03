import { createRoute } from "@hono/zod-openapi";
import { LiveTokenSchema } from "@willy/shared";
import type { Context } from "hono";
import { setCookie } from "hono/cookie";
import type { NatsConfig } from "../config";
import { newRouter, type SessionEnv } from "../http";
import { mintBrowserJwt } from "./jwt";
import { liveCookieName } from "./keys";

const LIVE_COOKIE_SECONDS = 86_400;

/** Sets the browser's NATS cookie for `webOrigin`; `__Host-` names are Secure. */
function setLiveCookie(c: Context, webOrigin: string, value: string, maxAge: number): void {
  const name = liveCookieName(webOrigin);
  const secure = name.startsWith("__Host-");
  setCookie(c, name, value, { httpOnly: true, sameSite: "Lax", path: "/", maxAge, secure });
}

/** Expires the browser's NATS cookie. */
export function clearLiveCookie(c: Context, webOrigin: string): void {
  setLiveCookie(c, webOrigin, "", 0);
}

const tokenRoute = createRoute({
  method: "post",
  path: "/live/token",
  responses: {
    200: {
      description: "The WebSocket URL and the expiry of the NATS cookie just set, or not live",
      content: { "application/json": { schema: LiveTokenSchema } },
    },
  },
});

/** Mints the signed-in user's 24-hour subscribe-only NATS JWT into an httpOnly cookie. */
export function liveTokenRoutes(nats: NatsConfig | null, now: () => Date, webOrigin: string) {
  return newRouter<SessionEnv>().openapi(tokenRoute, async (c) => {
    if (!nats) return c.json({ live: false as const }, 200);
    const userId = c.var.user.id;
    const { jwt, expiresAt } = await mintBrowserJwt(nats.signingSeed, nats.account, userId, now());
    setLiveCookie(c, webOrigin, jwt, LIVE_COOKIE_SECONDS);
    c.var.log.debug({ userId }, "live token minted");
    return c.json(
      { live: true as const, url: nats.wsUrl, expiresAt: expiresAt.toISOString() },
      200,
    );
  });
}
