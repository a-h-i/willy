import { beforeEach, describe, expect, test } from "bun:test";
import type { WorkerInfo } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { workers } from "../src/db/schema";
import { closeSession } from "../src/workers/sessions";
import { authenticateWorker, createWorkerToken, revokeWorker } from "../src/workers/tokens";
import { captureLogs, sessionFor, testApp, workerApi } from "./helpers";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let anon: Awaited<ReturnType<typeof testApp>>["anon"];
let db: Db;
let user: Awaited<ReturnType<typeof testApp>>["user"];
let logs: ReturnType<typeof captureLogs>;

beforeEach(async () => {
  logs = captureLogs();
  ({ app, anon, db, user } = await testApp({ logger: logs.logger }));
});

async function post(path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const createWorker = (name: string) => createWorkerToken(db, name);

describe("worker tokens", () => {
  test("created token authenticates and is never listed", async () => {
    const created = await createWorker("laptop");
    expect(created.token).toStartWith("wly_");

    const res = await app.request("/workers");
    expect(res.status).toBe(200);
    const list = (await res.json()) as WorkerInfo[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: created.id, name: "laptop", revokedAt: null });
    expect(JSON.stringify(list)).not.toContain(created.token);

    expect(await authenticateWorker(db, created.token)).toEqual({
      id: created.id,
      name: "laptop",
    });
  });

  test("authentication alone leaves last seen unset", async () => {
    const created = await createWorker("seen");
    await authenticateWorker(db, created.token);
    const [listed] = (await (await app.request("/workers")).json()) as WorkerInfo[];
    expect(listed?.lastSeenAt).toBeNull();
  });

  test("revoked token is rejected", async () => {
    const created = await createWorker("box");
    const res = await post(`/workers/${created.id}/revoke`, {});
    expect(res.status).toBe(204);
    expect(await authenticateWorker(db, created.token)).toBeNull();
  });

  test("revoking an unknown worker is 404", async () => {
    const res = await post("/workers/00000000-0000-4000-8000-000000000000/revoke", {});
    expect(res.status).toBe(404);
  });

  test("unknown token does not authenticate", async () => {
    expect(await authenticateWorker(db, "wly_nope")).toBeNull();
  });
});

describe("creating a worker token over the API", () => {
  test("creating a token returns it once and it authenticates a claim", async () => {
    const res = await post("/workers", { name: "  desk  " });
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      id: string;
      name: string;
      token: string;
      createdAt: string;
    };
    expect(created.name).toBe("desk");
    expect(created.token).toStartWith("wly_");

    const [row] = await db.select().from(workers).where(eq(workers.id, created.id));
    expect(row?.tokenHash).not.toBe(created.token);

    const claim = await workerApi(app, created.token, { capabilities: ["job:ping"] }).claim();
    expect(claim.status).toBe(200);

    const record = logs.records().find((r) => r.msg === "worker token created");
    expect(record).toMatchObject({ userId: user.id, workerId: created.id });
    expect(logs.lines.join("\n")).not.toContain(created.token);
  });

  test("the list never contains a token or its hash", async () => {
    const res = await post("/workers", { name: "desk" });
    const created = (await res.json()) as { token: string };
    const [row] = await db.select().from(workers);
    const listed = JSON.stringify(await (await app.request("/workers")).json());
    expect(listed).not.toContain(created.token);
    expect(listed).not.toContain(row?.tokenHash ?? "missing");
    expect(listed).not.toContain("token");
  });

  test("a second worker of the same name is 409 name_taken", async () => {
    expect((await post("/workers", { name: "desk" })).status).toBe(201);
    const again = await post("/workers", { name: "desk" });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "name_taken" });
  });

  test("a revoked worker's name can be used again and both rows are listed", async () => {
    const first = (await (await post("/workers", { name: "desk" })).json()) as { id: string };
    expect((await post(`/workers/${first.id}/revoke`, {})).status).toBe(204);
    const again = await post("/workers", { name: "desk" });
    expect(again.status).toBe(201);
    const second = (await again.json()) as { id: string };

    const list = (await (await app.request("/workers")).json()) as WorkerInfo[];
    expect(
      list.map(({ id, name, revokedAt }) => ({ id, name, revoked: revokedAt !== null })),
    ).toEqual([
      { id: first.id, name: "desk", revoked: true },
      { id: second.id, name: "desk", revoked: false },
    ]);
  });

  test("a name revoked and reused is still refused while its new token is active", async () => {
    const first = (await (await post("/workers", { name: "desk" })).json()) as { id: string };
    await post(`/workers/${first.id}/revoke`, {});
    expect((await post("/workers", { name: "desk" })).status).toBe(201);
    const third = await post("/workers", { name: "desk" });
    expect(third.status).toBe(409);
    expect(await third.json()).toEqual({ error: "name_taken" });
  });

  test("a blank or 61-character name is 400", async () => {
    expect((await post("/workers", { name: "   " })).status).toBe(400);
    expect((await post("/workers", { name: "x".repeat(61) })).status).toBe(400);
    expect((await post("/workers", { name: "x".repeat(60) })).status).toBe(201);
  });

  test("a body-less create is 400", async () => {
    expect((await app.request("/workers", { method: "POST" })).status).toBe(400);
  });

  test("creating without a session is 401", async () => {
    expect((await anon.request("/workers", { method: "POST" })).status).toBe(401);
  });
});

const CLAIM = `/workers/session/${crypto.randomUUID()}/claim`;

describe("worker auth", () => {
  test("missing bearer gets 401 on a worker route", async () => {
    const res = await app.request(CLAIM, { method: "POST" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("unknown bearer gets 401 on a worker route", async () => {
    const res = await app.request(CLAIM, {
      method: "POST",
      headers: { authorization: "Bearer wly_unknown" },
    });
    expect(res.status).toBe(401);
  });

  test("revoked bearer gets 401 on a worker route", async () => {
    const created = await createWorker("gone");
    await post(`/workers/${created.id}/revoke`, {});
    const res = await app.request(CLAIM, {
      method: "POST",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.status).toBe(401);
  });

  test("valid bearer passes worker auth and reaches validation", async () => {
    const created = await createWorker("ok");
    const res = await app.request("/workers/session", {
      method: "POST",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.status).toBe(400);
  });
});

test("worker routes are published in the OpenAPI spec", async () => {
  const spec = (await (await app.request("/openapi.json")).json()) as { paths: object };
  expect(Object.keys(spec.paths)).toEqual(
    expect.arrayContaining(["/workers", "/workers/{id}/revoke"]),
  );
});

describe("worker active flag", () => {
  const NOW = new Date("2026-03-01T12:00:00.000Z");

  test("GET /workers marks a token active only while it has a live session", async () => {
    ({ app, db } = await testApp({ now: () => NOW }));
    const opened = async (name: string, at: Date | null) => {
      const { id } = await createWorkerToken(db, name);
      if (at) await sessionFor(db, id, ["job:ping"], { now: at });
      return id;
    };
    await opened("live", new Date(NOW.getTime() - 60_000));
    await opened("expired", new Date(NOW.getTime() - 121_000));
    await revokeWorker(db, await opened("revoked", new Date(NOW.getTime() - 60_000)), NOW);
    await opened("never", null);
    const closed = await opened("closed", null);
    const { id: session } = await sessionFor(db, closed, ["job:ping"], { now: NOW });
    await closeSession(db, closed, session, NOW);

    const list = (await (await app.request("/workers")).json()) as WorkerInfo[];

    const active = Object.fromEntries(list.map((w) => [w.name, w.active]));
    expect(active).toEqual({
      live: true,
      expired: false,
      revoked: false,
      never: false,
      closed: false,
    });
  });
});
