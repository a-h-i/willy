import { describe, expect, test } from "bun:test";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { workerSessions, workers } from "../src/db/schema";
import { closeSession, endSessionsOf, findSession, openSession } from "../src/workers/sessions";
import { authenticateWorker, createWorkerToken } from "../src/workers/tokens";
import { declarationFor, heldTransaction, IDENTIFY, lockWaits, testApp } from "./helpers";

const T = new Date("2026-06-01T12:00:00.000Z");
const later = (ms: number) => new Date(T.getTime() + ms);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A test app whose clock reads `clock.now`. */
async function setup() {
  const clock = { now: T };
  const env = await testApp({ now: () => clock.now });
  return { ...env, clock };
}

type App = Awaited<ReturnType<typeof testApp>>["app"];

const identify = (app: App, token: string | null, body: unknown = IDENTIFY, host?: string) =>
  app.request("/workers/session", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(host ? { host } : {}),
    },
    body: JSON.stringify(body),
  });

const close = (app: App, token: string, id: string) =>
  app.request(`/workers/session/${id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });

async function opened(app: App, token: string): Promise<string> {
  const res = await identify(app, token);
  expect(res.status).toBe(201);
  return ((await res.json()) as { sessionId: string }).sessionId;
}

const sessionsOf = (db: Db, workerId: string) =>
  db
    .select()
    .from(workerSessions)
    .where(eq(workerSessions.workerId, workerId))
    .orderBy(asc(workerSessions.createdAt), asc(workerSessions.id));

const liveSessionsOf = (db: Db, workerId: string) =>
  db
    .select()
    .from(workerSessions)
    .where(and(eq(workerSessions.workerId, workerId), isNull(workerSessions.endedAt)));

describe("POST /workers/session", () => {
  test("identify returns a session", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const res = await identify(app, token);
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      sessionId: expect.stringMatching(UUID),
      protocolVersion: 3,
      heartbeatSeconds: 30,
      leaseSeconds: 120,
      expiresAt: later(120_000).toISOString(),
    });
    const [row] = await sessionsOf(db, id);
    expect(row).toEqual(
      expect.objectContaining({
        id: body.sessionId as string,
        protocolVersion: 3,
        instance: IDENTIFY.instance,
        buildVersion: IDENTIFY.buildVersion,
        capabilities: IDENTIFY.capabilities,
        lanes: IDENTIFY.lanes,
        createdAt: T,
        lastHeartbeatAt: T,
        expiresAt: later(120_000),
        endedAt: null,
        endReason: null,
      }),
    );
    const [worker] = await db.select().from(workers).where(eq(workers.id, id));
    expect(worker?.lastSeenAt).toEqual(T);
  });

  test("two identifies on one token give two live sessions", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const first = await opened(app, token);
    const second = await opened(app, token);
    expect(first).not.toBe(second);
    const live = await liveSessionsOf(db, id);
    expect(live.map((s) => s.id).sort()).toEqual([first, second].sort());
  });

  test("identify with protocol 2 is 426 with supported [3]", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const res = await identify(app, token, { ...IDENTIFY, protocolVersion: 2, prompts: [] });
    expect(res.status).toBe(426);
    expect(await res.json()).toEqual({ error: "unsupported_version", supported: [3] });
    expect(await sessionsOf(db, id)).toEqual([]);
  });

  test("a tool capability without a declaration is 400 at its path", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const body = { ...IDENTIFY, capabilities: ["job:ping", "tool:x"], lanes: [], tools: [] };
    const res = await identify(app, token, body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("no tool declaration");
    expect(await sessionsOf(db, id)).toEqual([]);
    const declared = { ...body, tools: [declarationFor("tool:x")] };
    expect((await identify(app, token, declared)).status).toBe(201);
  });

  test("identify with protocol 1 is 426 with supported [3], even when the rest of the body is wrong", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const res = await identify(app, token, { protocolVersion: 1, junk: true });
    expect(res.status).toBe(426);
    expect(await res.json()).toEqual({ error: "unsupported_version", supported: [3] });
    expect(await sessionsOf(db, id)).toEqual([]);
  });

  test("an identify the schema refuses is 400", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const [deterministic, localLlm] = IDENTIFY.lanes;
    if (!deterministic || !localLlm) throw new Error("fixture lanes missing");
    const refused: Record<string, unknown> = {
      "an undeclared lane capability": {
        ...IDENTIFY,
        lanes: [{ ...localLlm, capabilities: ["llm:ollama:qwen3:32b"] }],
      },
      "one capability in two lanes": {
        ...IDENTIFY,
        lanes: [deterministic, { ...localLlm, capabilities: ["net"] }],
      },
      "two lanes of one name": {
        ...IDENTIFY,
        lanes: [deterministic, { ...localLlm, lane: "deterministic" }],
      },
      "an instance holding a NUL": { ...IDENTIFY, instance: "box\u0000:1" },
      "501 capabilities": {
        ...IDENTIFY,
        capabilities: Array.from({ length: 501 }, (_, i) => `tool:t${i}`),
        lanes: [],
      },
      "9 lanes": {
        ...IDENTIFY,
        lanes: Array.from({ length: 9 }, (_, i) => ({
          lane: `lane_${"abcdefghi"[i]}`,
          limit: 1,
          capabilities: [],
        })),
      },
      "a limit of -1": { ...IDENTIFY, lanes: [{ ...localLlm, limit: -1 }] },
      "a capability twice in one lane": {
        ...IDENTIFY,
        lanes: [{ ...localLlm, capabilities: ["llm:ollama:qwen3:14b", "llm:ollama:qwen3:14b"] }],
      },
    };
    for (const [why, body] of Object.entries(refused)) {
      const res = await identify(app, token, body);
      const answer = (await res.json()) as { error?: string };
      expect({ why, status: res.status, error: answer.error }).toEqual({
        why,
        status: 400,
        error: "invalid_request",
      });
    }
    expect(await sessionsOf(db, id)).toEqual([]);
  });

  test("an identify over 256 KiB is 400", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const res = await identify(app, token, { ...IDENTIFY, padding: "x".repeat(256 * 1024) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
    expect(await sessionsOf(db, id)).toEqual([]);
  });

  test("identify without a token, and with a revoked one, is 401", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    await db.update(workers).set({ revokedAt: T }).where(eq(workers.id, id));
    for (const bearer of [null, token]) {
      const res = await identify(app, bearer);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    expect(await sessionsOf(db, id)).toEqual([]);
  });
});

describe("DELETE /workers/session/{id}", () => {
  test("close ends the session at once and a second close is 204", async () => {
    const { app, db, clock } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const sessionId = await opened(app, token);
    clock.now = later(5_000);
    expect((await close(app, token, sessionId)).status).toBe(204);
    expect(await sessionsOf(db, id)).toEqual([
      expect.objectContaining({ id: sessionId, endedAt: later(5_000), endReason: "closed" }),
    ]);
    clock.now = later(9_000);
    expect((await close(app, token, sessionId)).status).toBe(204);
    expect(await sessionsOf(db, id)).toEqual([
      expect.objectContaining({ id: sessionId, endedAt: later(5_000), endReason: "closed" }),
    ]);
  });

  test("closing an expired session is 204", async () => {
    const { app, db, clock } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    const sessionId = await opened(app, token);
    clock.now = later(120_000);
    expect((await close(app, token, sessionId)).status).toBe(204);
    expect(await sessionsOf(db, id)).toMatchObject([{ endedAt: null, endReason: null }]);
  });

  test("closing an unknown id, a malformed id and another token's session is 404 unknown_session", async () => {
    const { app, db } = await setup();
    const a = await createWorkerToken(db, "worker-a");
    const b = await createWorkerToken(db, "worker-b");
    const bSession = await opened(app, b.token);
    for (const id of [crypto.randomUUID(), "not-a-uuid", bSession]) {
      const res = await close(app, a.token, id);
      expect({ id, status: res.status, body: await res.json() }).toEqual({
        id,
        status: 404,
        body: { error: "unknown_session" },
      });
    }
    expect(await liveSessionsOf(db, b.id)).toHaveLength(1);
  });
});

describe("revoking a worker token", () => {
  test("revoking a token ends its live sessions and leaves another token's", async () => {
    const { app, db, clock } = await setup();
    const a = await createWorkerToken(db, "worker-a");
    const b = await createWorkerToken(db, "worker-b");
    await opened(app, a.token);
    await opened(app, a.token);
    await opened(app, b.token);
    clock.now = later(10_000);
    expect((await app.request(`/workers/${a.id}/revoke`, { method: "POST" })).status).toBe(204);
    expect(await sessionsOf(db, a.id)).toEqual([
      expect.objectContaining({ endedAt: later(10_000), endReason: "revoked" }),
      expect.objectContaining({ endedAt: later(10_000), endReason: "revoked" }),
    ]);
    expect(await liveSessionsOf(db, b.id)).toHaveLength(1);
    expect((await identify(app, a.token)).status).toBe(401);
  });

  test("an identify that races a revoke leaves no live session", async () => {
    const { app, db } = await setup();
    const { id, token } = await createWorkerToken(db, "loman");
    expect(await authenticateWorker(db, token)).not.toBeNull();
    const revoke = await heldTransaction(db, async (tx) => {
      await tx.update(workers).set({ revokedAt: T }).where(eq(workers.id, id));
      await endSessionsOf(tx, id, T);
    });
    const opening = openSession(db, id, IDENTIFY, T);
    const request = identify(app, token);
    await lockWaits(db, 2, opening);
    revoke.release();
    await revoke.done;
    expect(await opening).toBe("revoked");
    expect((await request).status).toBe(401);
    expect(await liveSessionsOf(db, id)).toEqual([]);
  });

  test("openSession for a revoked token returns revoked and inserts nothing", async () => {
    const { db } = await setup();
    const { id } = await createWorkerToken(db, "loman");
    await db.update(workers).set({ revokedAt: T }).where(eq(workers.id, id));
    expect(await openSession(db, id, IDENTIFY, T)).toBe("revoked");
    expect(await sessionsOf(db, id)).toEqual([]);
  });
});

describe("session lifetime", () => {
  test("a session lives as long as a lease, and heartbeats four times within it", async () => {
    const env = await testApp({ now: () => T, leaseSeconds: 60 });
    const { id, token } = await createWorkerToken(env.db, "loman");
    const res = await identify(env.app, token);
    expect(await res.json()).toMatchObject({ heartbeatSeconds: 15, leaseSeconds: 60 });
    const [row] = await sessionsOf(env.db, id);
    expect(row?.expiresAt).toEqual(later(60_000));
  });
});

describe("findSession", () => {
  test("tells a live session from an ended or expired one, and another token's or a malformed id from none", async () => {
    const { db } = await setup();
    const a = await createWorkerToken(db, "worker-a");
    const b = await createWorkerToken(db, "worker-b");
    const open = async (workerId: string) => {
      const opened = await openSession(db, workerId, IDENTIFY, T);
      if (opened === "revoked") throw new Error("session not opened");
      return opened.id;
    };
    const live = await open(a.id);
    const closed = await open(a.id);
    const other = await open(b.id);
    await closeSession(db, a.id, closed, T);

    expect(await findSession(db, a.id, live, later(119_000))).toEqual({
      id: live,
      workerId: a.id,
      instance: IDENTIFY.instance,
      capabilities: IDENTIFY.capabilities,
    });
    expect(await findSession(db, a.id, live, later(120_000))).toBe("expired");
    expect(await findSession(db, a.id, closed, T)).toBe("expired");
    expect(await findSession(db, a.id, other, T)).toBe("unknown");
    expect(await findSession(db, a.id, "not-a-uuid", T)).toBe("unknown");
    expect(await findSession(db, a.id, crypto.randomUUID(), T)).toBe("unknown");
    await db.update(workers).set({ revokedAt: T }).where(eq(workers.id, a.id));
    expect(await findSession(db, a.id, live, later(1_000))).toBe("expired");
  });
});
