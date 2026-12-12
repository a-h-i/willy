import { createRoute } from "@hono/zod-openapi";
import type { SignInError } from "@willy/shared";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { Db } from "../db/client";
import { type AppEnv, ErrorSchema, newRouter } from "../http";
import { setSessionCookie } from "./middleware";
import type { AppOidc } from "./oidc";
import { signInWithOidc } from "./oidc-users";

/** How long a started sign-in waits for the provider's callback. */
const FLOW_SECONDS = 600;

const flowCookieName = (secure: boolean) => (secure ? "__Host-willy_oidc" : "willy_oidc");

const flowCookie = (c: Context, secure: boolean, value: string, maxAge: number) =>
  setCookie(c, flowCookieName(secure), value, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge,
    secure,
  });

const notConfigured = {
  description: "OIDC is not configured",
  content: { "application/json": { schema: ErrorSchema } },
};

const startRoute = createRoute({
  method: "get",
  path: "/auth/oidc/start",
  responses: {
    302: { description: "To the provider's sign-in, or to the sign-in page with error=failed" },
    404: notConfigured,
  },
});

const callbackRoute = createRoute({
  method: "get",
  path: "/auth/oidc/callback",
  responses: {
    302: {
      description:
        "Signed in and to the dashboard, or to the sign-in page with error=not_allowed, email_taken, disabled, no_email or failed",
    },
    404: notConfigured,
  },
});

/** The error code a failure carries in logs: the library's code, else the error's name. */
const errorCode = (err: unknown): string =>
  err instanceof Error ? String((err as { code?: unknown }).code ?? err.name) : "unknown";

/** Starts OIDC sign-in and finishes it at the callback; neither needs a session. */
export function oidcRoutes(
  db: Db,
  now: () => Date,
  { oidc, secure, webOrigin }: { oidc: AppOidc | null; secure: boolean; webOrigin: string },
) {
  const issuerHost = oidc ? new URL(oidc.rules.issuer).host : "";
  const refuse = (c: Context<AppEnv>, code: SignInError) =>
    c.redirect(`${webOrigin}/sign-in?error=${code}`, 302);

  return newRouter<AppEnv>()
    .openapi(startRoute, async (c) => {
      if (!oidc) return c.json({ error: "not_found" }, 404);
      let started: { url: URL; flow: string };
      try {
        started = await oidc.client.start();
      } catch (err) {
        c.var.log.warn({ issuer: issuerHost, code: errorCode(err) }, "oidc start failed");
        return refuse(c, "failed");
      }
      flowCookie(c, secure, started.flow, FLOW_SECONDS);
      return c.redirect(started.url.href, 302);
    })

    .openapi(callbackRoute, async (c) => {
      if (!oidc) return c.json({ error: "not_found" }, 404);
      const flow = getCookie(c, flowCookieName(secure));
      flowCookie(c, secure, "", 0);
      if (!flow) {
        c.var.log.warn({ issuer: issuerHost, code: "no_flow" }, "oidc sign-in failed");
        return refuse(c, "failed");
      }
      let claims: Awaited<ReturnType<AppOidc["client"]["finish"]>>;
      try {
        claims = await oidc.client.finish(new URL(c.req.url).searchParams, flow);
      } catch (err) {
        c.var.log.warn({ issuer: issuerHost, code: errorCode(err) }, "oidc sign-in failed");
        return refuse(c, "failed");
      }
      let result: Awaited<ReturnType<typeof signInWithOidc>>;
      try {
        result = await signInWithOidc(db, oidc.rules, claims, now());
      } catch (err) {
        c.var.log.error({ issuer: issuerHost, err }, "oidc sign-in failed");
        return refuse(c, "failed");
      }
      if ("refused" in result) {
        c.var.log.warn({ issuer: issuerHost, code: result.refused }, "oidc sign-in refused");
        return refuse(c, result.refused);
      }
      setSessionCookie(c, result.token, secure);
      c.var.log.info({ userId: result.userId, issuer: issuerHost }, "signed in with oidc");
      return c.redirect(`${webOrigin}/`, 302);
    });
}
