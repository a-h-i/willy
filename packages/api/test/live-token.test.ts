import { describe, expect, test } from "bun:test";
import { decode, type User } from "@nats-io/jwt";
import { LiveTokenSchema } from "@willy/shared";
import type { NatsConfig } from "../src/config";
import { accountPublicKey, newNatsKeys, publicKey } from "../src/live/keys";
import { testApp } from "./helpers";

const NOW = new Date("2026-12-03T10:00:00.400Z");
const HTTP_ORIGIN = "http://127.0.0.1:5173";
const HTTPS_ORIGIN = "https://willy.example";
const keys = newNatsKeys();
const NATS: NatsConfig = {
  url: "nats://127.0.0.1:55436",
  wsUrl: "wss://willy.example/nats",
  signingSeed: keys.signingSeed,
  account: accountPublicKey(keys),
};

const mint = (
  request: (path: string, init?: RequestInit) => Response | Promise<Response>,
  headers: Record<string, string> = {},
) => request("/live/token", { method: "POST", headers });

/** The attributes of the `Set-Cookie` header naming `name`, lowercased, without its value. */
function cookieAttributes(res: Response, name: string): string[] | undefined {
  const header = res.headers.getSetCookie().find((h) => h.startsWith(`${name}=`));
  return header
    ?.split(";")
    .slice(1)
    .map((a) => a.trim().toLowerCase());
}

const cookieValue = (res: Response, name: string) =>
  res.headers
    .getSetCookie()
    .find((h) => h.startsWith(`${name}=`))
    ?.split(";")[0]
    ?.slice(name.length + 1);

describe("POST /live/token", () => {
  test("without a session it is 401", async () => {
    const { anon } = await testApp({ webOrigin: HTTP_ORIGIN, nats: NATS, now: () => NOW });

    const res = await mint(anon.request);

    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie().some((h) => h.startsWith("willy_nats="))).toBe(false);
  });

  test("the cookie is httpOnly, SameSite=Lax, 24 hours, host-only, Path=/", async () => {
    const { app } = await testApp({ webOrigin: HTTP_ORIGIN, nats: NATS, now: () => NOW });

    const res = await mint(app.request);

    expect(res.status).toBe(200);
    const attributes = cookieAttributes(res, "willy_nats");
    expect(attributes).toBeDefined();
    expect(attributes).toContain("httponly");
    expect(attributes).toContain("samesite=lax");
    expect(attributes).toContain("max-age=86400");
    expect(attributes).toContain("path=/");
    expect(attributes).not.toContain("secure");
    expect(attributes?.some((a) => a.startsWith("domain="))).toBe(false);
  });

  test("on https the cookie is __Host-willy_nats, Secure, Path=/", async () => {
    const { app } = await testApp({ webOrigin: HTTPS_ORIGIN, nats: NATS, now: () => NOW });

    const res = await mint(app.request);

    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().some((h) => h.startsWith("willy_nats="))).toBe(false);
    const attributes = cookieAttributes(res, "__Host-willy_nats");
    expect(attributes).toContain("secure");
    expect(attributes).toContain("path=/");
    expect(attributes?.some((a) => a.startsWith("domain="))).toBe(false);
  });

  test("the JWT in the cookie decodes to bearer, 24 hours, subscribe willy.>, publish denied, signed by the configured key and naming the user", async () => {
    const { app, user } = await testApp({ webOrigin: HTTP_ORIGIN, nats: NATS, now: () => NOW });

    const res = await mint(app.request);
    const jwt = cookieValue(res, "willy_nats");
    if (!jwt) throw new Error("no willy_nats cookie");
    const claims = decode<User>(jwt);

    expect(claims.name).toBe(user.id);
    expect(claims.iss).toBe(publicKey(keys.signingSeed));
    expect(claims.nats.issuer_account).toBe(NATS.account);
    expect(claims.nats.bearer_token).toBe(true);
    expect(claims.exp).toBe(Math.floor(NOW.getTime() / 1000) + 86_400);
    expect(claims.nats.sub).toEqual({ allow: ["willy.>"] });
    expect(claims.nats.pub).toEqual({ deny: [">"] });
    expect(claims.nats.allowed_connection_types).toEqual(["WEBSOCKET"]);
    const body = LiveTokenSchema.parse(await res.json());
    expect(body).toEqual({
      live: true,
      url: NATS.wsUrl,
      expiresAt: new Date((claims.exp as number) * 1000).toISOString(),
    });
  });

  test("unconfigured it answers live false and sets no cookie", async () => {
    const { app } = await testApp({ webOrigin: HTTP_ORIGIN, nats: null, now: () => NOW });

    const res = await mint(app.request);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ live: false });
    expect(res.headers.getSetCookie().some((h) => h.includes("willy_nats="))).toBe(false);
  });

  test("a POST from another origin is refused", async () => {
    const { app } = await testApp({ webOrigin: HTTP_ORIGIN, nats: NATS, now: () => NOW });

    const res = await mint(app.request, { origin: "https://evil.example" });

    expect(res.status).toBe(403);
    expect(res.headers.getSetCookie().some((h) => h.startsWith("willy_nats="))).toBe(false);
  });

  test("the reply's url is the configured WebSocket URL, path included", async () => {
    const wsUrl = "ws://127.0.0.1:8787/nats";
    const { app } = await testApp({
      webOrigin: HTTP_ORIGIN,
      nats: { ...NATS, wsUrl },
      now: () => NOW,
    });

    const res = await mint(app.request, { origin: HTTP_ORIGIN });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ live: true, url: wsUrl });
  });
});

describe("POST /auth/logout", () => {
  test("logout clears the cookie", async () => {
    const { app } = await testApp({ webOrigin: HTTP_ORIGIN, nats: NATS, now: () => NOW });

    const res = await app.request("/auth/logout", { method: "POST" });

    expect(res.status).toBe(204);
    expect(cookieValue(res, "willy_nats")).toBe("");
    const attributes = cookieAttributes(res, "willy_nats");
    expect(attributes).toContain("max-age=0");
    expect(attributes).toContain("path=/");
  });

  test("on https logout clears __Host-willy_nats", async () => {
    const { app } = await testApp({ webOrigin: HTTPS_ORIGIN, nats: NATS, now: () => NOW });

    const res = await app.request("/auth/logout", { method: "POST" });

    expect(cookieValue(res, "__Host-willy_nats")).toBe("");
    expect(cookieAttributes(res, "__Host-willy_nats")).toContain("max-age=0");
  });
});
