import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { USERS_LOCK_KEY } from "../src/auth/routes";
import { resetUserPassword } from "../src/cli/user-password";
import type { Db } from "../src/db/client";
import { sessions, users } from "../src/db/schema";
import { captureLogs, heldTransaction, lockWaits, TEST_PASSWORD_COST, testApp } from "./helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;

const PASSWORD = "attention must be paid";
const BIFF = { name: "Biff Loman", email: "biff@loman.example" };
const HAPPY = {
  name: "Happy Loman",
  email: "happy@loman.example",
  password: "the woods are burning",
};

let setup: Setup;
let db: Db;
let logs: ReturnType<typeof captureLogs>;
let clock: Date;

const json = (method: string, body?: unknown, cookie?: string): RequestInit => ({
  method,
  headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const login = (email: string, password: string) =>
  setup.anon.request("/auth/login", json("POST", { email, password }));

const addHappy = async () => {
  const res = await setup.app.request("/users", json("POST", HAPPY));
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
};

/** The `name=value` pair of the session cookie a response sets. */
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

const sessionsOf = async (userId: string) =>
  (await db.select().from(sessions).where(eq(sessions.userId, userId))).length;

const lines = (msg: string) => logs.records().filter((r) => r.msg === msg);

beforeEach(async () => {
  logs = captureLogs("info");
  clock = new Date(Date.now() + 60_000);
  setup = await testApp({ logger: logs.logger, now: () => clock });
  db = setup.db;
});

describe("adding users", () => {
  test("a user adds another, who can sign in with the initial password", async () => {
    const res = await setup.app.request("/users", json("POST", HAPPY));

    expect(res.status).toBe(201);
    const happy = (await res.json()) as Record<string, unknown> & { id: string };
    expect(happy).toEqual({
      id: expect.any(String),
      name: "Happy Loman",
      email: "happy@loman.example",
      createdAt: clock.toISOString(),
      disabledAt: null,
      you: false,
    });
    const [row] = await db.select().from(users).where(eq(users.id, happy.id));
    expect(row?.createdBy).toBe(setup.user.id);
    expect((await login(HAPPY.email, HAPPY.password)).status).toBe(200);
    expect(lines("user added")).toMatchObject([
      { level: 30, userId: setup.user.id, targetUserId: happy.id },
    ]);
    expect(logs.lines.join("\n")).not.toContain("happy@loman.example");
  });

  test("adding an email that exists in another case is 409 email_taken", async () => {
    const res = await setup.app.request(
      "/users",
      json("POST", { ...HAPPY, email: " LINDA@Loman.example " }),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "email_taken" });
    expect(await db.select().from(users)).toHaveLength(1);
  });

  test("an add without a body or with a short password is 400", async () => {
    expect((await setup.app.request("/users", { method: "POST" })).status).toBe(400);
    const res = await setup.app.request("/users", json("POST", { ...HAPPY, password: "short" }));
    expect(res.status).toBe(400);
  });
});

describe("adding users with password sign-in off", () => {
  test("a user is added without a password and has none", async () => {
    const off = await testApp({ logger: logs.logger, now: () => clock, passwordLogin: false });
    const res = await off.app.request("/users", json("POST", BIFF));
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const [row] = await off.db.select().from(users).where(eq(users.id, id));
    expect(row?.passwordHash).toBeNull();
  });

  test("with password sign-in on, an add without a password is 400 under password", async () => {
    const res = await setup.app.request("/users", json("POST", BIFF));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: { path: string[] }[] };
    expect(body.error).toBe("invalid_request");
    expect(body.issues.map((i) => i.path)).toEqual([["password"]]);
    expect(await db.select().from(users)).toHaveLength(1);
  });
});

describe("listing users", () => {
  test("the list pages through every user once in creation order and marks you", async () => {
    for (const [i, offset] of [0, 0, 1_000, 1_000].entries()) {
      clock = new Date(clock.getTime() + offset);
      const res = await setup.app.request(
        "/users",
        json("POST", {
          name: `Salesman ${i}`,
          email: `salesman${i}@loman.example`,
          password: PASSWORD,
        }),
      );
      expect(res.status).toBe(201);
    }
    const expected = await db
      .select({ id: users.id })
      .from(users)
      .orderBy(users.createdAt, users.id);

    const seen: { id: string; you: boolean }[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `&cursor=${cursor}` : "";
      const res = await setup.app.request(`/users?limit=2${query}`);
      expect(res.status).toBe(200);
      const page = (await res.json()) as {
        items: { id: string; you: boolean }[];
        nextCursor: string | null;
      };
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);

    expect(seen.map((u) => u.id)).toEqual(expected.map((u) => u.id));
    expect(seen[0]).toMatchObject({ id: setup.user.id, you: true });
    expect(seen.filter((u) => u.you)).toHaveLength(1);
  });

  test("a bad cursor is 400 with path cursor", async () => {
    const res = await setup.app.request("/users?cursor=bm90LWEtY3Vyc29y");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ issues: [{ path: ["cursor"] }] });
  });
});

describe("disabling users", () => {
  test("a user cannot disable themselves", async () => {
    const res = await setup.app.request(`/users/${setup.user.id}/disable`, { method: "POST" });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "cannot_disable_self" });
    expect((await setup.app.request("/users")).status).toBe(200);
  });

  test("a disabled user's existing session is refused on the next request", async () => {
    const biff = await setup.signIn(BIFF.name, BIFF.email);
    expect((await biff.request("/users")).status).toBe(200);

    const res = await setup.app.request(`/users/${biff.user.id}/disable`, { method: "POST" });

    expect(res.status).toBe(204);
    expect((await biff.request("/users")).status).toBe(401);
    expect(await sessionsOf(biff.user.id)).toBe(0);
    expect(lines("user disabled")).toMatchObject([
      { level: 30, userId: setup.user.id, targetUserId: biff.user.id },
    ]);
  });

  test("a disabled user cannot sign in; enabling restores it", async () => {
    const happy = await addHappy();
    expect((await setup.app.request(`/users/${happy}/disable`, { method: "POST" })).status).toBe(
      204,
    );
    const list = (await (await setup.app.request("/users")).json()) as {
      items: { id: string; disabledAt: string | null }[];
    };
    expect(list.items.find((u) => u.id === happy)?.disabledAt).toBe(clock.toISOString());

    const refused = await login(HAPPY.email, HAPPY.password);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: "invalid_credentials" });

    expect((await setup.app.request(`/users/${happy}/enable`, { method: "POST" })).status).toBe(
      204,
    );
    expect((await login(HAPPY.email, HAPPY.password)).status).toBe(200);
    expect(lines("user enabled")).toMatchObject([
      { level: 30, userId: setup.user.id, targetUserId: happy },
    ]);
  });

  test("an unknown user is 404 for disable, enable and reset", async () => {
    const id = crypto.randomUUID();
    for (const res of [
      await setup.app.request(`/users/${id}/disable`, { method: "POST" }),
      await setup.app.request(`/users/${id}/enable`, { method: "POST" }),
      await setup.app.request(`/users/${id}/password`, json("PUT", { password: PASSWORD })),
    ]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  test("two users disabling each other at once: one is disabled, the other's request is 401", async () => {
    const biff = await setup.signIn(BIFF.name, BIFF.email);
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT pg_advisory_xact_lock(${USERS_LOCK_KEY})`),
    );

    const lindaDisables = setup.app.request(`/users/${biff.user.id}/disable`, { method: "POST" });
    const biffDisables = biff.request(`/users/${setup.user.id}/disable`, { method: "POST" });
    await lockWaits(db, 2);
    held.release();
    await held.done;
    const statuses = (await Promise.all([lindaDisables, biffDisables])).map((r) => r.status);

    expect(statuses.sort()).toEqual([204, 401]);
    const disabled = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`${users.disabledAt} IS NOT NULL`);
    expect(disabled).toHaveLength(1);
  });
});

describe("passwords", () => {
  test("a password reset ends the user's sessions and the new password signs in", async () => {
    const biff = await setup.signIn(BIFF.name, BIFF.email);

    const res = await setup.app.request(
      `/users/${biff.user.id}/password`,
      json("PUT", { password: "a brand new password" }),
    );

    expect(res.status).toBe(204);
    expect((await biff.request("/users")).status).toBe(401);
    expect((await login(BIFF.email, PASSWORD)).status).toBe(401);
    expect((await login(BIFF.email, "a brand new password")).status).toBe(200);
    expect(lines("password reset")).toMatchObject([
      { level: 30, userId: setup.user.id, targetUserId: biff.user.id },
    ]);
    expect(logs.lines.join("\n")).not.toContain("a brand new password");
  });

  test("a user cannot reset their own password that way", async () => {
    const res = await setup.app.request(
      `/users/${setup.user.id}/password`,
      json("PUT", { password: "a brand new password" }),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "cannot_reset_self" });
    expect((await login("linda@loman.example", PASSWORD)).status).toBe(200);
  });

  test("changing your own password needs the current one, ends your other sessions, and this browser carries on with a new cookie while the old one is refused", async () => {
    const other = cookieOf(await login("linda@loman.example", PASSWORD));
    const next = "the woman in boston";

    const wrong = await setup.app.request(
      "/auth/password",
      json("PUT", { current: "not my password", next }),
    );
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({ error: "wrong_password" });

    const res = await setup.app.request("/auth/password", json("PUT", { current: PASSWORD, next }));

    expect(res.status).toBe(204);
    const fresh = cookieOf(res);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
    expect((await setup.app.request("/users")).status).toBe(401);
    expect((await setup.anon.request("/users", { headers: { cookie: other } })).status).toBe(401);
    expect((await setup.anon.request("/users", { headers: { cookie: fresh } })).status).toBe(200);
    expect(await sessionsOf(setup.user.id)).toBe(1);
    expect((await login("linda@loman.example", PASSWORD)).status).toBe(401);
    expect((await login("linda@loman.example", next)).status).toBe(200);
  });

  test("a user cannot disable or reset themselves with their id in upper case", async () => {
    const own = setup.user.id.toUpperCase();

    const disable = await setup.app.request(`/users/${own}/disable`, { method: "POST" });
    const reset = await setup.app.request(
      `/users/${own}/password`,
      json("PUT", { password: "a brand new password" }),
    );

    expect(disable.status).toBe(409);
    expect(await disable.json()).toEqual({ error: "cannot_disable_self" });
    expect(reset.status).toBe(409);
    expect(await reset.json()).toEqual({ error: "cannot_reset_self" });
    expect((await setup.app.request("/users")).status).toBe(200);
    expect((await login("linda@loman.example", PASSWORD)).status).toBe(200);
  });

  test("wrong current passwords count in the sign-in throttle and lock the change with 429", async () => {
    const change = (current: string) =>
      setup.app.request("/auth/password", json("PUT", { current, next: "the woman in boston" }));
    for (let i = 0; i < 5; i++) expect((await change("not my password")).status).toBe(403);

    const locked = await change(PASSWORD);

    expect(locked.status).toBe(429);
    expect(await locked.json()).toEqual({ error: "too_many_attempts", retryAfterSeconds: 30 });
    expect((await login("linda@loman.example", PASSWORD)).status).toBe(429);
  });

  test("a password change is logged without secrets", async () => {
    const next = "the woman in boston";
    const res = await setup.app.request("/auth/password", json("PUT", { current: PASSWORD, next }));

    expect(res.status).toBe(204);
    expect(lines("password changed")).toMatchObject([{ level: 30, userId: setup.user.id }]);
    const all = logs.lines.join("\n");
    expect(all).not.toContain(next);
    expect(all).not.toContain(PASSWORD);
  });

  test("a password change without a body is 400", async () => {
    expect((await setup.app.request("/auth/password", { method: "PUT" })).status).toBe(400);
  });
});

describe("user:password", () => {
  test("the CLI sets a password that signs in and ends old sessions", async () => {
    const biff = await setup.signIn(BIFF.name, BIFF.email);

    const reset = await resetUserPassword(db, " Biff@Loman.example", TEST_PASSWORD_COST);

    if (!("password" in reset)) throw new Error("password not reset");
    expect(reset.password).toHaveLength(20);
    expect((await biff.request("/users")).status).toBe(401);
    expect((await login(BIFF.email, reset.password)).status).toBe(200);
    expect(await resetUserPassword(db, "nobody@loman.example", TEST_PASSWORD_COST)).toEqual({
      refused: "unknown_email",
    });
  });

  test("the CLI refuses a disabled user and leaves their password", async () => {
    const biff = await setup.signIn(BIFF.name, BIFF.email);
    await db.update(users).set({ disabledAt: clock }).where(eq(users.id, biff.user.id));

    expect(await resetUserPassword(db, BIFF.email, TEST_PASSWORD_COST)).toEqual({
      refused: "disabled",
    });
    await db.update(users).set({ disabledAt: null }).where(eq(users.id, biff.user.id));
    expect((await login(BIFF.email, PASSWORD)).status).toBe(200);
  });

  test("the script prints the password once, and refuses an unknown email or a disabled user with exit 1", async () => {
    const script = join(import.meta.dir, "../src/cli/user-password.ts");
    const env = {
      ...process.env,
      DATABASE_URL:
        process.env.TEST_DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy_test",
    };
    const run = async (email: string) => {
      const proc = Bun.spawn(["bun", script, "--", email], { env, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { out, err, code };
    };

    const known = await run(BIFF.email.replace("biff", "linda"));
    expect(known.code).toBe(0);
    const printed = known.out.trim().split("\n");
    expect(printed).toHaveLength(1);
    expect((await login("linda@loman.example", printed[0] ?? "")).status).toBe(200);

    const unknown = await run("nobody@loman.example");
    expect(unknown.code).toBe(1);
    expect(unknown.out).toBe("");
    expect(unknown.err).toContain("no user");

    const biff = await setup.signIn(BIFF.name, BIFF.email);
    await db.update(users).set({ disabledAt: clock }).where(eq(users.id, biff.user.id));
    const disabled = await run(BIFF.email);
    expect(disabled.code).toBe(1);
    expect(disabled.out).toBe("");
    expect(disabled.err).toContain("disabled");
  });
});
