import { beforeEach, describe, expect, test } from "bun:test";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { WorkerInfo } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { workers } from "../src/db/schema";
import { authenticateWorker, createWorkerToken } from "../src/workers/tokens";
import { testApp } from "./helpers";

let app: OpenAPIHono;
let db: Db;

beforeEach(async () => {
  ({ app, db } = await testApp());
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

  test("successful authentication records last seen", async () => {
    const created = await createWorker("seen");
    await authenticateWorker(db, created.token);
    const [listed] = (await (await app.request("/workers")).json()) as WorkerInfo[];
    expect(listed?.lastSeenAt).toBeString();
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

describe("worker auth", () => {
  test("missing bearer gets 401 on a worker route", async () => {
    const res = await app.request("/jobs/claim", { method: "POST" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("unknown bearer gets 401 on a worker route", async () => {
    const res = await app.request("/jobs/claim", {
      method: "POST",
      headers: { authorization: "Bearer wly_unknown" },
    });
    expect(res.status).toBe(401);
  });

  test("revoked bearer gets 401 on a worker route", async () => {
    const created = await createWorker("gone");
    await post(`/workers/${created.id}/revoke`, {});
    const res = await app.request("/jobs/claim", {
      method: "POST",
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(res.status).toBe(401);
  });

  test("valid bearer passes worker auth and reaches validation", async () => {
    const created = await createWorker("ok");
    const res = await app.request("/jobs/claim", {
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

  test("GET /workers marks fresh workers active and stale or revoked ones not", async () => {
    ({ app, db } = await testApp({ now: () => NOW }));
    const seen = async (name: string, lastSeenAt: Date | null, revokedAt: Date | null = null) => {
      const { id } = await createWorkerToken(db, name);
      await db.update(workers).set({ lastSeenAt, revokedAt }).where(eq(workers.id, id));
    };
    await seen("fresh", new Date(NOW.getTime() - 60_000));
    await seen("stale", new Date(NOW.getTime() - 11 * 60_000));
    await seen("revoked", new Date(NOW.getTime() - 60_000), NOW);
    await seen("never", null);

    const list = (await (await app.request("/workers")).json()) as WorkerInfo[];

    const active = Object.fromEntries(list.map((w) => [w.name, w.active]));
    expect(active).toEqual({ fresh: true, stale: false, revoked: false, never: false });
  });
});
