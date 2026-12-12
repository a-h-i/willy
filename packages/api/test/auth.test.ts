import { beforeEach, describe, expect, test } from "bun:test";
import { silentLogger } from "@willy/shared/log";
import { sql } from "drizzle-orm";
import { passwordWork } from "../src/auth/passwords";
import { USERS_LOCK_KEY } from "../src/auth/routes";
import { signInThrottle } from "../src/auth/throttle";
import type { Db } from "../src/db/client";
import { companies, issues, leadTransitions, sessions, users } from "../src/db/schema";
import { issueRecorder } from "../src/issues/record";
import { captureLogs, heldTransaction, lockWaits, resetDb, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["anon"];

/** The bare app over a database without users. */
async function blankApp(opts: Parameters<typeof testApp>[0]) {
  const { anon, db } = await testApp(opts);
  await resetDb(db);
  return { app: anon, db };
}

const CODE = "ABCDEFGHIJKLMNOPQRST";
const NOW = new Date("2026-12-01T10:00:00Z");
const LINDA = {
  name: "Linda Loman",
  email: "linda@loman.example",
  password: "attention must be paid",
};

let app: App;
let db: Db;

const post = (path: string, body?: unknown, cookie?: string, target: App = app) =>
  target.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const setUp = (body: object = {}, target: App = app) =>
  post("/auth/setup", { code: CODE, ...LINDA, ...body }, undefined, target);

const login = (email: string, password: string, cookie?: string, target: App = app) =>
  post("/auth/login", { email, password }, cookie, target);

const status = (cookie?: string) =>
  app.request("/auth/status", { headers: cookie ? { cookie } : {} });

/** The `name=value` pair of the session cookie a response sets. */
function cookieOf(res: Response): string {
  const header = res.headers.get("set-cookie") ?? "";
  return header.split(";")[0] ?? "";
}

async function sessionCount(): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(sessions);
  return row?.n ?? 0;
}

beforeEach(async () => {
  ({ app, db } = await blankApp({ setupCode: CODE, now: () => NOW }));
});

describe("setup", () => {
  test("status says setup is required while there are no users", async () => {
    const res = await status();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      setupRequired: true,
      attachments: false,
      oidc: null,
      passwordLogin: true,
      user: null,
    });
  });

  test("setup with the code creates the user, answers Me and sets an httpOnly SameSite=Lax cookie", async () => {
    const res = await setUp();
    expect(res.status).toBe(201);
    const me = (await res.json()) as Record<string, unknown>;
    expect(me).toEqual({
      id: expect.any(String),
      name: "Linda Loman",
      email: "linda@loman.example",
      leadsLookedAt: null,
    });
    const header = res.headers.get("set-cookie") ?? "";
    expect(header).toMatch(/^willy_session=[\w-]{43};/);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/");
    expect(header).toContain("Max-Age=2592000");
    expect(header).not.toContain("Secure");
    const [user] = await db.select().from(users);
    expect(me.id).toBe(user?.id);
    expect(user?.createdAt).toEqual(NOW);
    expect(user?.passwordHash).toStartWith("$argon2id$");
    expect(await (await status()).json()).toMatchObject({ setupRequired: false });
  });

  test("the cookie is Secure when the web origin is https", async () => {
    ({ app } = await blankApp({ setupCode: CODE, webOrigin: "https://willy.example" }));
    const res = await setUp();
    expect(res.status).toBe(201);
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  test("under an https web origin the cookie is named __Host-willy_session", async () => {
    ({ app } = await blankApp({ setupCode: CODE, webOrigin: "https://willy.example" }));
    const cookie = cookieOf(await setUp());
    expect(cookie).toStartWith("__Host-willy_session=");
    const res = await status(cookie);
    expect(await res.json()).toMatchObject({ user: { name: "Linda Loman" } });
    expect(await (await status(cookie.replace("__Host-", ""))).json()).toMatchObject({
      user: null,
    });
  });

  test("setup with a wrong code is 403 bad_setup_code", async () => {
    const res = await setUp({ code: "ABCDEFGHIJKLMNOPQRSX" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "bad_setup_code" });
    expect(await db.select().from(users)).toEqual([]);
  });

  test("setup after a user exists is 409 already_set_up", async () => {
    expect((await setUp()).status).toBe(201);
    const res = await setUp({ email: "biff@loman.example" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_set_up" });
  });

  test("two setups at once with different emails create one user", async () => {
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT pg_advisory_xact_lock(${USERS_LOCK_KEY})`),
    );
    const first = setUp();
    const second = setUp({ name: "Biff Loman", email: "biff@loman.example" });
    await lockWaits(db, 2, Promise.all([first, second]));
    held.release();
    await held.done;
    const answers = await Promise.all([first, second]);
    expect(answers.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.select().from(users)).toHaveLength(1);
    expect(await sessionCount()).toBe(1);
  });

  test("a password of 11 characters is 400 with path password", async () => {
    const res = await setUp({ password: "x".repeat(11) });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: { path: string[] }[] };
    expect(body.error).toBe("invalid_request");
    expect(body.issues.map((i) => i.path)).toEqual([["password"]]);
  });

  test("a name or email with a NUL is 400", async () => {
    expect((await setUp({ name: "Linda\u0000Loman" })).status).toBe(400);
    expect((await setUp({ email: "linda\u0000@loman.example" })).status).toBe(400);
    expect((await setUp({ password: "attention must\u0000be paid" })).status).toBe(400);
    expect(await db.select().from(users)).toEqual([]);
  });

  test("an email is stored trimmed and lower-cased and signs in in any case", async () => {
    expect((await setUp({ email: "  Linda@Loman.Example " })).status).toBe(201);
    const [user] = await db.select().from(users);
    expect(user?.email).toBe("linda@loman.example");
    const res = await login("LINDA@loman.EXAMPLE", LINDA.password);
    expect(res.status).toBe(200);
  });

  test("setup adopts user moves made before accounts and leaves willy's rows alone", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "wagner.example", name: "Wagner" })
      .returning({ id: companies.id });
    const companyId = company?.id as string;
    const row = (toStatus: "new" | "ready" | "contacted", actor: "user" | "willy", at: string) => ({
      companyId,
      toStatus,
      actor,
      at: new Date(at),
    });
    await db
      .insert(leadTransitions)
      .values([
        row("new", "willy", "2026-11-01T00:00:00Z"),
        row("ready", "willy", "2026-11-02T00:00:00Z"),
        row("contacted", "user", "2026-11-03T00:00:00Z"),
      ]);

    const created = await setUp();
    const { id } = (await created.json()) as { id: string };

    const rows = await db
      .select({ to: leadTransitions.toStatus, userId: leadTransitions.userId })
      .from(leadTransitions)
      .orderBy(leadTransitions.at);
    expect(rows.map((r) => [r.to, r.userId])).toEqual([
      ["new", null],
      ["ready", null],
      ["contacted", id],
    ]);
  });
});

describe("looked at", () => {
  const lookAt = (cookie: string, at: unknown) =>
    app.request("/auth/looked-at", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ at }),
    });
  const lookedAt = async (cookie: string) =>
    ((await (await status(cookie)).json()) as { user: { leadsLookedAt: string | null } }).user
      .leadsLookedAt;

  test("looked-at keeps the later time and status returns it", async () => {
    const cookie = cookieOf(await setUp());
    const later = "2026-12-01T09:30:00.123Z";

    expect((await lookAt(cookie, later)).status).toBe(204);
    expect(await lookedAt(cookie)).toBe(later);
    expect((await lookAt(cookie, "2026-12-01T08:00:00.000Z")).status).toBe(204);
    expect(await lookedAt(cookie)).toBe(later);
    const login2 = await login(LINDA.email, LINDA.password);
    expect(await login2.json()).toMatchObject({ leadsLookedAt: later });
  });

  test("a looked-at time in the future is 400", async () => {
    const cookie = cookieOf(await setUp());

    const ahead = await lookAt(cookie, new Date(NOW.getTime() + 61_000).toISOString());
    expect(ahead.status).toBe(400);
    expect(await ahead.json()).toMatchObject({
      error: "invalid_request",
      issues: [{ path: ["at"] }],
    });
    for (const at of ["0000-01-01T00:00:00.000Z", "yesterday", null]) {
      expect((await lookAt(cookie, at)).status).toBe(400);
    }
    expect(await lookedAt(cookie)).toBeNull();
    const edge = new Date(NOW.getTime() + 60_000).toISOString();
    expect((await lookAt(cookie, edge)).status).toBe(204);
    expect(await lookedAt(cookie)).toBe(edge);
  });

  test("looked-at is per user", async () => {
    const linda = cookieOf(await setUp());
    const biff = { name: "Biff Loman", email: "biff@loman.example", password: LINDA.password };
    expect((await post("/users", biff, linda)).status).toBe(201);
    const biffCookie = cookieOf(await login(biff.email, biff.password));

    expect((await lookAt(biffCookie, "2026-12-01T09:00:00.000Z")).status).toBe(204);
    expect(await lookedAt(linda)).toBeNull();
    expect(await lookedAt(biffCookie)).toBe("2026-12-01T09:00:00.000Z");
  });
});

describe("sign-in", () => {
  test("sign-in with the right password answers Me and a session cookie", async () => {
    const { id } = (await (await setUp()).json()) as { id: string };
    const res = await login(LINDA.email, LINDA.password);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id,
      name: "Linda Loman",
      email: "linda@loman.example",
      leadsLookedAt: null,
    });
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/^willy_session=[\w-]{43}$/);
    expect(await (await status(cookie)).json()).toMatchObject({ user: { id } });
  });

  test("unknown email, wrong password and a disabled user all answer 401 invalid_credentials", async () => {
    await setUp();
    const unknown = await login("biff@loman.example", LINDA.password);
    const wrong = await login(LINDA.email, "the woman in boston");
    await db.update(users).set({ disabledAt: NOW });
    const disabled = await login(LINDA.email, LINDA.password);
    for (const res of [unknown, wrong, disabled]) {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid_credentials" });
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  test("a user without a password answers 401 invalid_credentials", async () => {
    await setUp();
    await db.update(users).set({ passwordHash: null });
    const res = await login(LINDA.email, LINDA.password);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_credentials" });
  });

  /** An app whose password check runs `between` after verifying and before the sign-in goes on. */
  async function appVerifyingThen(between: () => Promise<unknown>) {
    const real = passwordWork();
    const passwords = {
      ...real,
      verifyPassword: async (password: string, hash: string) => {
        const valid = await real.verifyPassword(password, hash);
        await between();
        return valid;
      },
    };
    ({ app, db } = await blankApp({ setupCode: CODE, now: () => NOW, passwords }));
    await setUp();
    await db.delete(sessions);
  }

  test("a password reset committed between the check and the session refuses the sign-in like a wrong password", async () => {
    await appVerifyingThen(() =>
      db.update(users).set({ passwordHash: "$argon2id$reset-by-a-teammate" }),
    );
    const res = await login(LINDA.email, LINDA.password);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_credentials" });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await sessionCount()).toBe(0);
  });

  test("a disable committed between the check and the session refuses the sign-in like a wrong password", async () => {
    await appVerifyingThen(() => db.update(users).set({ disabledAt: NOW }));
    const res = await login(LINDA.email, LINDA.password);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_credentials" });
    expect(res.headers.get("set-cookie")).toBeNull();
    await db.update(users).set({ disabledAt: null });
    expect(await sessionCount()).toBe(0);
  });

  test("a sign-in waits for a password reset in flight and is refused once it commits", async () => {
    await setUp();
    await db.delete(sessions);
    const held = await heldTransaction(db, (tx) =>
      tx.update(users).set({ passwordHash: "$argon2id$reset-by-a-teammate" }),
    );
    const signIn = Promise.resolve(login(LINDA.email, LINDA.password));
    await lockWaits(db, 1, signIn);
    held.release();
    await held.done;
    const res = await signIn;
    expect(res.status).toBe(401);
    expect(await sessionCount()).toBe(0);
  });

  test("signing in with an older session's cookie deletes that session", async () => {
    const older = cookieOf(await setUp());
    const res = await login(LINDA.email, LINDA.password, older);
    expect(res.status).toBe(200);
    expect(await sessionCount()).toBe(1);
    expect(await (await status(older)).json()).toMatchObject({ user: null });
    expect(await (await status(cookieOf(res))).json()).toMatchObject({
      user: { name: "Linda Loman" },
    });
  });

  test("status with the cookie names the user; without it user is null", async () => {
    const created = await setUp();
    const { id } = (await created.json()) as { id: string };
    expect(await (await status(cookieOf(created))).json()).toEqual({
      setupRequired: false,
      attachments: false,
      oidc: null,
      passwordLogin: true,
      user: { id, name: "Linda Loman", email: "linda@loman.example", leadsLookedAt: null },
    });
    expect(await (await status()).json()).toEqual({
      setupRequired: false,
      attachments: false,
      oidc: null,
      passwordLogin: true,
      user: null,
    });
  });

  test("sign-out deletes the session and clears the cookie, and answers 204 again with the dead cookie", async () => {
    const cookie = cookieOf(await setUp());
    const out = await post("/auth/logout", undefined, cookie);
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toMatch(/^willy_session=; Max-Age=0;/);
    expect(await sessionCount()).toBe(0);
    const again = await post("/auth/logout", undefined, cookie);
    expect(again.status).toBe(204);
    expect(again.headers.get("set-cookie")).toMatch(/^willy_session=; Max-Age=0;/);
    expect((await post("/auth/logout")).status).toBe(204);
  });

  test("sign-in logs carry the user id and never the email", async () => {
    const logs = captureLogs();
    ({ app } = await blankApp({ setupCode: CODE, logger: logs.logger }));
    const { id } = (await (await setUp()).json()) as { id: string };
    await login(LINDA.email, "the woman in boston");
    const cookie = cookieOf(await login(LINDA.email, LINDA.password));
    await post("/auth/logout", undefined, cookie);
    const records = logs.records().filter((r) => r.msg !== "request");
    expect(records.map((r) => [r.level, r.msg, r.userId, r.reason])).toEqual([
      [30, "setup complete", id, undefined],
      [40, "sign-in failed", undefined, "invalid"],
      [30, "signed in", id, undefined],
      [30, "signed out", id, undefined],
    ]);
    expect(logs.lines.join("")).not.toContain("loman.example");
    expect(logs.lines.join("")).not.toContain(cookie.split("=")[1] as string);
  });
});

describe("password sign-in off", () => {
  test("setup and sign-in are refused with 403 password_login_off", async () => {
    const off = (await testApp({ setupCode: CODE, now: () => NOW, passwordLogin: false })).anon;
    await db.delete(users);
    const setup = await setUp({}, off);
    await setUp();
    const signIn = await login(LINDA.email, LINDA.password, undefined, off);
    for (const res of [setup, signIn]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "password_login_off" });
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });
});

describe("requests", () => {
  test("a setup or sign-in without a body is 400 and records no issue", async () => {
    ({ app } = await blankApp({ setupCode: CODE, issues: issueRecorder(db, silentLogger) }));
    for (const path of ["/auth/setup", "/auth/login"]) {
      const res = await app.request(path, { method: "POST" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_request" });
    }
    expect(await db.select().from(issues)).toEqual([]);
  });

  test("setup after a user exists is 409 without waiting for password work", async () => {
    const passwords = passwordWork({ slots: 1, waitMs: 20 });
    ({ app } = await blankApp({ setupCode: CODE, passwords }));
    expect((await setUp()).status).toBe(201);
    let release = () => {};
    const held = passwords.withSlot(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const res = await setUp({ email: "biff@loman.example" });
    release();
    await held;
    expect(res.status).toBe(409);
  });

  test("a busy setup is logged as setup failed, not as a sign-in", async () => {
    const logs = captureLogs();
    const passwords = passwordWork({ slots: 1, waitMs: 20 });
    ({ app } = await blankApp({ setupCode: CODE, passwords, logger: logs.logger }));
    let release = () => {};
    const held = passwords.withSlot(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const res = await setUp();
    release();
    await held;
    expect(res.status).toBe(429);
    const failures = logs.records().filter((r) => r.level === 40);
    expect(failures.map((r) => [r.msg, r.reason])).toEqual([["setup failed", "busy"]]);
  });
});

describe("sign-in throttle", () => {
  let clock: Date;

  beforeEach(async () => {
    clock = NOW;
    ({ app, db } = await blankApp({ setupCode: CODE, now: () => clock }));
    await setUp();
  });

  test("the sixth attempt after five failures is 429 too_many_attempts with retryAfterSeconds 30, and passes again after it", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await login(LINDA.email, "the woman in boston")).status).toBe(401);
    }
    const refused = await login(LINDA.email, LINDA.password);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "too_many_attempts", retryAfterSeconds: 30 });
    clock = new Date(NOW.getTime() + 29_000);
    expect(await (await login(LINDA.email, LINDA.password)).json()).toEqual({
      error: "too_many_attempts",
      retryAfterSeconds: 1,
    });
    clock = new Date(NOW.getTime() + 30_000);
    expect((await login(LINDA.email, LINDA.password)).status).toBe(200);
  });

  test("each further failure doubles the wait", async () => {
    for (let i = 0; i < 5; i++) await login(LINDA.email, "the woman in boston");
    clock = new Date(NOW.getTime() + 30_000);
    expect((await login(LINDA.email, "the woman in boston")).status).toBe(401);
    expect(await (await login(LINDA.email, LINDA.password)).json()).toEqual({
      error: "too_many_attempts",
      retryAfterSeconds: 60,
    });
  });

  test("a success clears the count", async () => {
    for (let i = 0; i < 4; i++) await login(LINDA.email, "the woman in boston");
    expect((await login(LINDA.email, LINDA.password)).status).toBe(200);
    for (let i = 0; i < 4; i++) {
      expect((await login(LINDA.email, "the woman in boston")).status).toBe(401);
    }
    expect((await login(LINDA.email, LINDA.password)).status).toBe(200);
  });

  test("an unknown email is throttled like a known one", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await login("charley@loman.example", "the woman in boston")).status).toBe(401);
    }
    const res = await login("charley@loman.example", "the woman in boston");
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "too_many_attempts", retryAfterSeconds: 30 });
  });

  test("when the throttle is full of locked emails a new email is refused, and an unlocked entry is evicted before a locked one", async () => {
    const throttle = signInThrottle({ max: 2 });
    ({ app } = await blankApp({ setupCode: CODE, now: () => NOW, throttle }));
    for (let i = 0; i < 5; i++) throttle.failed("willy@loman.example", NOW);
    throttle.failed("happy@loman.example", NOW);
    throttle.failed("biff@loman.example", NOW);
    expect(throttle.retryAfterSeconds("willy@loman.example", NOW)).toBe(30);
    for (let i = 0; i < 4; i++) throttle.failed("biff@loman.example", NOW);
    expect(throttle.retryAfterSeconds("biff@loman.example", NOW)).toBe(30);
    expect(throttle.retryAfterSeconds("happy@loman.example", NOW)).toBe(30);
    const res = await login("charley@loman.example", "the woman in boston");
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "too_many_attempts", retryAfterSeconds: 30 });
  });

  test("sign-ins beyond the concurrent limit are refused with 429, not queued without bound", async () => {
    const passwords = passwordWork({ slots: 1, waitMs: 20 });
    ({ app } = await blankApp({ setupCode: CODE, now: () => NOW, passwords }));
    await setUp();
    let release = () => {};
    const held = passwords.withSlot(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const res = await login(LINDA.email, LINDA.password);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "too_many_attempts", retryAfterSeconds: 1 });
    release();
    await held;
    expect((await login(LINDA.email, LINDA.password)).status).toBe(200);
  });
});
