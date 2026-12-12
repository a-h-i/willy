import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { oidcClient, oidcRedirectUri } from "../src/auth/oidc";
import type { OidcConfig } from "../src/config";
import type { Db } from "../src/db/client";
import { companies, leadTransitions, userIdentities, users } from "../src/db/schema";
import { fakeIssuer } from "./fake-oidc";
import { captureLogs, resetDb, TEST_USER, testApp } from "./helpers";

const ISSUER = "https://id.example/tenant";
const CLIENT = { id: "willy-client", secret: "client-secret" };
const WEB = "https://willy.example";
const SIGN_IN_FAILED = `${WEB}/sign-in?error=failed`;
const RULES: OidcConfig = {
  issuer: ISSUER,
  clientId: CLIENT.id,
  clientSecret: CLIENT.secret,
  name: "Acme ID",
  allowedDomains: [],
  groupsClaim: "groups",
  allowedGroups: [],
  trustEmail: false,
};

type Setup = Awaited<ReturnType<typeof testApp>>;
type Claims = { sub: string } & Record<string, unknown>;

let issuer: Awaited<ReturnType<typeof fakeIssuer>>;
let setup: Setup;
let db: Db;
let logs: ReturnType<typeof captureLogs>;

/** An app over a database holding `TEST_USER` (with a password), signing in through a fresh fake issuer. */
async function appWith(rules: Partial<OidcConfig> = {}, opts: { passwordLogin?: boolean } = {}) {
  issuer = await fakeIssuer(ISSUER, CLIENT);
  logs = captureLogs("info");
  const configured = { ...RULES, ...rules };
  setup = await testApp({
    webOrigin: WEB,
    logger: logs.logger,
    passwordLogin: opts.passwordLogin,
    oidc: {
      client: oidcClient(configured, oidcRedirectUri(WEB), issuer.fetch),
      rules: configured,
    },
  });
  db = setup.db;
}

const pair = (res: Response, name: string) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1);

const start = async () => {
  const res = await setup.anon.request("/auth/oidc/start");
  expect(res.status).toBe(302);
  return { location: res.headers.get("location") ?? "", flow: pair(res, "__Host-willy_oidc") };
};

const callback = (query: URLSearchParams, cookie?: string) =>
  setup.anon.request(`/auth/oidc/callback?${query}`, { headers: cookie ? { cookie } : {} });

/** Starts sign-in, signs in at the provider with `claims` and follows the callback. */
async function signIn(claims: Claims) {
  const { location, flow } = await start();
  const res = await callback(issuer.authorize(location, claims), flow);
  expect(res.status).toBe(302);
  return { location: res.headers.get("location"), session: pair(res, "__Host-willy_session") };
}

/** The signed-in user the session names, by `GET /auth/status`. */
async function whoIs(session: string | undefined) {
  expect(session).toBeDefined();
  const res = await setup.anon.request("/auth/status", { headers: { cookie: session ?? "" } });
  return ((await res.json()) as { user: { id: string; name: string; email: string } | null }).user;
}

const userCount = async () => (await db.select().from(users)).length;
const identities = () => db.select().from(userIdentities);
const lindaId = () => setup.user.id;

describe("status and start", () => {
  test("status names the provider and says password sign-in is off; setup is not required", async () => {
    await appWith({}, { passwordLogin: false });
    await resetDb(db);
    const res = await setup.anon.request("/auth/status");
    expect(await res.json()).toEqual({
      setupRequired: false,
      attachments: false,
      oidc: { name: "Acme ID" },
      passwordLogin: false,
      user: null,
    });
  });

  test("without OIDC, status says so and start and callback are 404", async () => {
    const plain = await testApp();
    const status = await (await plain.anon.request("/auth/status")).json();
    expect(status).toMatchObject({ oidc: null, passwordLogin: true });
    for (const path of ["/auth/oidc/start", "/auth/oidc/callback?code=x&state=y"]) {
      expect((await plain.anon.request(path)).status).toBe(404);
    }
  });

  test("start redirects to the provider with PKCE, a nonce and the callback behind /api, and sets a short-lived flow cookie", async () => {
    await appWith();
    const res = await setup.anon.request("/auth/oidc/start");
    const url = new URL(res.headers.get("location") ?? "");
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: CLIENT.id,
      response_type: "code",
      redirect_uri: "https://willy.example/api/auth/oidc/callback",
      scope: "openid email profile",
      code_challenge_method: "S256",
      code_challenge: expect.any(String),
      state: expect.any(String),
      nonce: expect.any(String),
    });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith("__Host-willy_oidc=")) ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("Max-Age=600");
  });
});

describe("sign-in", () => {
  test("a first sign-in that meets both allow-lists creates a user and a session; the next finds them by subject even with a new email", async () => {
    await appWith({ allowedDomains: ["acme.example"], allowedGroups: ["sales"] });
    const first = await signIn({
      sub: "willy-1",
      email: "willy@acme.example",
      email_verified: true,
      name: "Willy Loman",
      groups: ["sales", "travel"],
    });
    expect(first.location).toBe(`${WEB}/`);
    const willy = await whoIs(first.session);
    expect(willy).toMatchObject({ name: "Willy Loman", email: "willy@acme.example" });
    expect(
      await setup.db
        .select()
        .from(users)
        .where(eq(users.id, willy?.id ?? "")),
    ).toMatchObject([{ passwordHash: null, createdBy: null }]);

    const second = await signIn({
      sub: "willy-1",
      email: "w.loman@acme.example",
      email_verified: true,
      groups: "sales",
    });
    expect(second.location).toBe(`${WEB}/`);
    expect(await whoIs(second.session)).toEqual(willy);
    expect(await userCount()).toBe(2);
    expect(await identities()).toMatchObject([
      { issuer: ISSUER, subject: "willy-1", userId: willy?.id },
    ]);
  });

  test("an account added without a password is linked when the provider verified the email", async () => {
    await appWith({}, { passwordLogin: false });
    const added = await setup.app.request("/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Biff Loman", email: "biff@loman.example" }),
    });
    expect(added.status).toBe(201);
    const { id } = (await added.json()) as { id: string };

    const res = await signIn({ sub: "biff", email: "Biff@Loman.example", email_verified: true });
    expect(res.location).toBe(`${WEB}/`);
    expect((await whoIs(res.session))?.id).toBe(id);
    expect(await identities()).toMatchObject([{ subject: "biff", userId: id }]);
  });

  test("a password user is linked by an unverified email when the install trusts the issuer's emails", async () => {
    await appWith({ trustEmail: true });
    const res = await signIn({ sub: "linda", email: TEST_USER.email });
    expect((await whoIs(res.session))?.id).toBe(lindaId());
    expect(await userCount()).toBe(1);
  });

  test("an existing user's email without email_verified or trust is refused as email_taken, with no session or second account", async () => {
    await appWith();
    for (const claims of [
      { sub: "imposter-1", email: "Linda@Loman.example" },
      { sub: "imposter-2", email: TEST_USER.email, email_verified: false },
      { sub: "imposter-3", preferred_username: TEST_USER.email, email_verified: true },
    ]) {
      const res = await signIn(claims);
      expect(res.location).toBe(`${WEB}/sign-in?error=email_taken`);
      expect(res.session).toBeUndefined();
    }
    expect(await userCount()).toBe(1);
    expect(await identities()).toEqual([]);
  });

  test("an email already linked to another subject of the issuer is email_taken, even verified", async () => {
    await appWith();
    const first = await signIn({ sub: "mallory", email: "alice@acme.example" });
    const owner = await whoIs(first.session);
    const second = await signIn({
      sub: "alice",
      email: "alice@acme.example",
      email_verified: true,
    });
    expect(second.location).toBe(`${WEB}/sign-in?error=email_taken`);
    expect(second.session).toBeUndefined();
    expect(await identities()).toMatchObject([{ subject: "mallory", userId: owner?.id }]);
  });

  test("the first OIDC sign-in on an empty install creates the first user, who takes the moves made before accounts", async () => {
    await appWith();
    await resetDb(db);
    const [company] = await db
      .insert(companies)
      .values({ domain: "wagner.example", name: "Wagner" })
      .returning({ id: companies.id });
    await db.insert(leadTransitions).values({
      companyId: company?.id as string,
      toStatus: "contacted",
      actor: "user",
      at: new Date("2026-11-03T00:00:00Z"),
    });

    const res = await signIn({ sub: "first", email: "first@acme.example" });
    const first = await whoIs(res.session);
    expect(first?.email).toBe("first@acme.example");
    const moves = await db.select({ userId: leadTransitions.userId }).from(leadTransitions);
    expect(moves).toEqual([{ userId: first?.id ?? "" }]);
  });

  test("a name the name rule refuses gives way to the email", async () => {
    await appWith();
    const res = await signIn({ sub: "long", email: "long@acme.example", name: "x".repeat(81) });
    expect((await whoIs(res.session))?.name).toBe("long@acme.example");
  });
});

describe("refusals", () => {
  test("outside the allowed domains, or in one without a verified email, is not_allowed", async () => {
    await appWith({ allowedDomains: ["acme.example"] });
    for (const claims of [
      { sub: "a", email: "a@other.example", email_verified: true },
      { sub: "b", email: "b@acme.example" },
    ]) {
      const res = await signIn(claims);
      expect(res.location).toBe(`${WEB}/sign-in?error=not_allowed`);
      expect(res.session).toBeUndefined();
    }
    expect(await userCount()).toBe(1);
  });

  test("without an allowed group, or after leaving it, is not_allowed", async () => {
    await appWith({ allowedGroups: ["sales"] });
    const none = await signIn({ sub: "happy", email: "happy@acme.example" });
    expect(none.location).toBe(`${WEB}/sign-in?error=not_allowed`);
    const member = await signIn({ sub: "happy", email: "happy@acme.example", groups: ["sales"] });
    expect(member.location).toBe(`${WEB}/`);
    const left = await signIn({ sub: "happy", email: "happy@acme.example", groups: ["support"] });
    expect(left.location).toBe(`${WEB}/sign-in?error=not_allowed`);
    expect(left.session).toBeUndefined();
  });

  test("a disabled user is refused as disabled, found by subject or by email", async () => {
    await appWith();
    const first = await signIn({ sub: "happy", email: "happy@acme.example" });
    const happy = await whoIs(first.session);
    await db.update(users).set({ disabledAt: new Date() });

    const bySubject = await signIn({ sub: "happy", email: "happy@acme.example" });
    const byEmail = await signIn({ sub: "linda", email: TEST_USER.email, email_verified: true });
    for (const res of [bySubject, byEmail]) {
      expect(res.location).toBe(`${WEB}/sign-in?error=disabled`);
      expect(res.session).toBeUndefined();
    }
    expect(await identities()).toMatchObject([{ subject: "happy", userId: happy?.id }]);
  });

  test("without an email, or with a username that is not one, is no_email", async () => {
    await appWith();
    for (const claims of [{ sub: "a" }, { sub: "b", preferred_username: "biff" }]) {
      const res = await signIn(claims);
      expect(res.location).toBe(`${WEB}/sign-in?error=no_email`);
    }
    expect(await userCount()).toBe(1);
  });

  test("refusals are logged with the code and the issuer's host, never the email or subject", async () => {
    await appWith();
    await signIn({ sub: "imposter-sub", email: TEST_USER.email });
    expect(logs.records().filter((r) => r.msg === "oidc sign-in refused")).toMatchObject([
      { level: 40, code: "email_taken", issuer: "id.example" },
    ]);
    const text = logs.lines.join("\n");
    expect(text).not.toContain(TEST_USER.email);
    expect(text).not.toContain("imposter-sub");
  });

  test("a provider error, a wrong state, a missing flow cookie or a refused code is failed", async () => {
    await appWith();
    const cases: [string, () => Promise<Response>][] = [
      [
        "provider error",
        async () => {
          const { location, flow } = await start();
          const state = new URL(location).searchParams.get("state") ?? "";
          return callback(new URLSearchParams({ error: "access_denied", state }), flow);
        },
      ],
      [
        "wrong state",
        async () => {
          const { location, flow } = await start();
          const query = issuer.authorize(location, { sub: "a", email: "a@acme.example" });
          query.set("state", "someone-elses-state");
          return callback(query, flow);
        },
      ],
      [
        "no flow cookie",
        async () => {
          const { location } = await start();
          return callback(issuer.authorize(location, { sub: "a", email: "a@acme.example" }));
        },
      ],
      [
        "another flow's nonce",
        async () => {
          const { location, flow } = await start();
          const claims = { sub: "a", email: "a@acme.example", nonce: "someone-elses-nonce" };
          return callback(issuer.authorize(location, claims), flow);
        },
      ],
      [
        "token refused",
        async () => {
          const { location, flow } = await start();
          issuer.fail({ token: true });
          return callback(issuer.authorize(location, { sub: "a", email: "a@acme.example" }), flow);
        },
      ],
    ];
    for (const [name, run] of cases) {
      const res = await run();
      expect({ name, location: res.headers.get("location") }).toEqual({
        name,
        location: SIGN_IN_FAILED,
      });
      expect(pair(res, "__Host-willy_session")).toBeUndefined();
    }
    expect(await userCount()).toBe(1);
  });

  test("a sign-in that throws is failed, logged at error without the email, subject or callback query", async () => {
    await appWith();
    const { location, flow } = await start();
    const query = issuer.authorize(location, { sub: "nul\u0000sub", email: "nul@acme.example" });
    const res = await callback(query, flow);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(SIGN_IN_FAILED);
    expect(pair(res, "__Host-willy_session")).toBeUndefined();
    const failed = logs.records().filter((r) => r.msg === "oidc sign-in failed");
    expect(failed).toMatchObject([{ level: 50, issuer: "id.example", err: { code: "22021" } }]);
    const text = logs.lines.join("\n");
    for (const secret of [
      "nul@acme.example",
      "nul\\u0000sub",
      query.get("code") ?? "",
      "callback?",
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(await userCount()).toBe(1);
  });

  test("start while the provider is down is failed, and works once it is back", async () => {
    await appWith();
    issuer.fail({ discovery: true });
    const down = await setup.anon.request("/auth/oidc/start");
    expect(down.headers.get("location")).toBe(SIGN_IN_FAILED);
    issuer.fail({ discovery: false });
    expect((await start()).location).toStartWith(`${ISSUER}/authorize`);
  });
});
