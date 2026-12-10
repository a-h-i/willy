import { describe, expect, test } from "bun:test";
import { SESSION_HEADER } from "@willy/shared/engine";
import { allowedHosts } from "../src/config";
import { createWorkerToken } from "../src/workers/tokens";
import { IDENTIFY, testApp } from "./helpers";

const FOREIGN = "willy.lan:8787";

const asWorker = (token: string, body?: unknown, session?: string) => ({
  method: "POST",
  headers: {
    host: FOREIGN,
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    ...(session ? { [SESSION_HEADER]: session } : {}),
  },
  body: body === undefined ? undefined : JSON.stringify(body),
});

async function identified(app: Awaited<ReturnType<typeof testApp>>["app"], token: string) {
  const res = await app.request("/workers/session", asWorker(token, IDENTIFY));
  expect(res.status).toBe(201);
  return ((await res.json()) as { sessionId: string }).sessionId;
}

describe("host allowlist", () => {
  test("a foreign Host gets 403 on a dashboard route", async () => {
    const { app } = await testApp();
    const res = await app.request("/workers", { headers: { host: "evil.example:8787" } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden_host" });
  });

  test("loopback hosts on any port reach the dashboard routes", async () => {
    const { app } = await testApp();
    for (const host of ["127.0.0.1:8787", "localhost:9000", "[::1]:8787", "localhost"]) {
      const res = await app.request("/workers", { headers: { host } });
      expect(res.status).toBe(200);
    }
  });

  test("claim, heartbeat and report work with a valid token under a foreign Host", async () => {
    const { app, db } = await testApp();
    const { token } = await createWorkerToken(db, "remote");
    const session = await identified(app, token);
    const claim = { want: ["job:ping"], max: 1, waitSeconds: 0 };
    const claimed = await app.request(`/workers/session/${session}/claim`, asWorker(token, claim));
    expect(claimed.status).toBe(200);
    expect(await claimed.json()).toEqual([]);
    const beat = await app.request(`/workers/session/${session}/heartbeat`, asWorker(token));
    expect(beat.status).toBe(200);
    const report = { level: "warning", kind: "tool_missing", message: "httpx not found" };
    const reported = await app.request(
      `/workers/session/${session}/report`,
      asWorker(token, report),
    );
    expect(reported.status).toBe(204);
  });

  test("a worker route still needs its token under a foreign Host", async () => {
    const { app } = await testApp();
    const res = await app.request(
      `/workers/session/${crypto.randomUUID()}/claim`,
      asWorker("wly_wrong", { want: ["job:ping"], max: 1, waitSeconds: 0 }),
    );
    expect(res.status).toBe(401);
  });

  test("complete, fail and release answer on any host", async () => {
    const { app, db } = await testApp();
    const { token } = await createWorkerToken(db, "remote");
    const session = await identified(app, token);
    const leaseToken = crypto.randomUUID();
    for (const [action, body] of [
      ["complete", { leaseToken, result: {} }],
      ["fail", { leaseToken, error: "boom" }],
      ["release", { leaseToken, reason: "quota" }],
    ] as const) {
      const res = await app.request(
        `/jobs/${crypto.randomUUID()}/${action}`,
        asWorker(token, body, session),
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "lease_lost" });
    }
  });

  test("identify and close answer on any host with a token", async () => {
    const { app, db } = await testApp();
    const { token } = await createWorkerToken(db, "remote");
    const sessionId = await identified(app, token);
    const closed = await app.request(`/workers/session/${sessionId}`, {
      ...asWorker(token),
      method: "DELETE",
    });
    expect(closed.status).toBe(204);
  });

  test("WILLY_ALLOWED_HOSTS entries pass, with their port when one is given", async () => {
    const hosts = allowedHosts({ WILLY_ALLOWED_HOSTS: "willy.lan:8787, nas.local" });
    const { app } = await testApp({ allowedHosts: hosts });
    const status = async (host: string) =>
      (await app.request("/workers", { headers: { host } })).status;
    expect(await status("willy.lan:8787")).toBe(200);
    expect(await status("willy.lan:9999")).toBe(403);
    expect(await status("NAS.local:8787")).toBe(200);
  });

  test("WILLY_HOST is allowed unless it is a wildcard bind", () => {
    expect(allowedHosts({ WILLY_HOST: "192.168.1.5" })).toContain("192.168.1.5");
    expect(allowedHosts({ WILLY_HOST: "0.0.0.0" })).not.toContain("0.0.0.0");
  });
});
