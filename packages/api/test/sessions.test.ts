import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { sessionAuth } from "../src/auth/middleware";
import { createSession, resolveSession } from "../src/auth/sessions";
import type { Db } from "../src/db/client";
import { sessions, users } from "../src/db/schema";
import type { SessionEnv } from "../src/http";
import { resetDb, testDb } from "./helpers";

const NOW = new Date("2026-12-01T10:00:00Z");
const DAY_MS = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);

let db: Db;
let clock: Date;
let userId: string;

/** A router behind `sessionAuth` answering the signed-in user's id. */
function guarded() {
  return new Hono<SessionEnv>()
    .use(sessionAuth(db, () => clock, false))
    .get("/me", (c) => c.json({ id: c.var.user.id, sessionId: c.var.sessionId }));
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  clock = NOW;
  const [user] = await db
    .insert(users)
    .values({
      email: "linda@loman.example",
      name: "Linda Loman",
      passwordHash: "unused",
      createdAt: NOW,
    })
    .returning();
  userId = user?.id as string;
});

describe("sessions", () => {
  test("a session unused for 30 days is refused", async () => {
    const used = await createSession(db, userId, NOW);
    const unused = await createSession(db, userId, NOW);
    const app = guarded();
    clock = at(30 * DAY_MS - 1);
    const live = await app.request("/me", { headers: { cookie: `willy_session=${used.token}` } });
    expect(live.status).toBe(200);
    clock = at(30 * DAY_MS);
    const res = await app.request("/me", { headers: { cookie: `willy_session=${unused.token}` } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(await resolveSession(db, unused.token, clock)).toBeNull();
  });

  test("a request after one hour moves the expiry and re-sends the cookie", async () => {
    const { token, sessionId } = await createSession(db, userId, NOW);
    const app = guarded();
    const cookie = `willy_session=${token}`;
    clock = at(59 * 60_000);
    const early = await app.request("/me", { headers: { cookie } });
    expect(await early.json()).toEqual({ id: userId, sessionId });
    expect(early.headers.get("set-cookie")).toBeNull();
    clock = at(61 * 60_000);
    const late = await app.request("/me", { headers: { cookie } });
    expect(late.status).toBe(200);
    expect(late.headers.get("set-cookie")).toStartWith(`willy_session=${token}; Max-Age=2592000;`);
    const [row] = await db.select().from(sessions);
    expect(row?.lastSeenAt).toEqual(clock);
    expect(row?.expiresAt).toEqual(at(61 * 60_000 + 30 * DAY_MS));
    clock = at(61 * 60_000 + 30 * DAY_MS - 1);
    expect((await app.request("/me", { headers: { cookie } })).status).toBe(200);
  });

  test("only the token's hash is stored", async () => {
    const { token } = await createSession(db, userId, NOW);
    const rows = await db.select().from(sessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).toBe(new Bun.CryptoHasher("sha256").update(token).digest("hex"));
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  test("a disabled user's session is refused", async () => {
    const { token } = await createSession(db, userId, NOW);
    await db.update(users).set({ disabledAt: NOW });
    expect(await resolveSession(db, token, NOW)).toBeNull();
    const res = await guarded().request("/me", { headers: { cookie: `willy_session=${token}` } });
    expect(res.status).toBe(401);
  });

  test("a request without a cookie or with an unknown token is refused", async () => {
    const app = guarded();
    expect((await app.request("/me")).status).toBe(401);
    const res = await app.request("/me", { headers: { cookie: "willy_session=nonsense" } });
    expect(res.status).toBe(401);
  });
});
