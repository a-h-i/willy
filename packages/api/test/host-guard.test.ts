import { describe, expect, test } from "bun:test";
import { allowedHosts } from "../src/config";
import { createWorkerToken } from "../src/workers/tokens";
import { IDENTIFY, testApp } from "./helpers";

const claim = (token: string, host: string) => ({
  method: "POST",
  headers: {
    host,
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({ capabilities: ["job:ping"], max: 1, waitSeconds: 0 }),
});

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

  test("a worker route with a valid token works under a foreign Host", async () => {
    const { app, db } = await testApp();
    const { token } = await createWorkerToken(db, "remote");
    const res = await app.request("/jobs/claim", claim(token, "willy.lan:8787"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("a worker route still needs its token under a foreign Host", async () => {
    const { app } = await testApp();
    const res = await app.request("/jobs/claim", claim("wly_wrong", "willy.lan:8787"));
    expect(res.status).toBe(401);
  });

  test("the release route answers on any host", async () => {
    const { app, db } = await testApp();
    const { token } = await createWorkerToken(db, "remote");
    const res = await app.request(`/jobs/${crypto.randomUUID()}/release`, {
      method: "POST",
      headers: {
        host: "willy.lan:8787",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ leaseToken: crypto.randomUUID(), reason: "quota" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "lease_lost" });
  });

  test("identify and close answer on any host with a token", async () => {
    const { app, db } = await testApp();
    const { token } = await createWorkerToken(db, "remote");
    const headers = {
      host: "willy.lan:8787",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    const opened = await app.request("/workers/session", {
      method: "POST",
      headers,
      body: JSON.stringify(IDENTIFY),
    });
    expect(opened.status).toBe(201);
    const { sessionId } = (await opened.json()) as { sessionId: string };
    const closed = await app.request(`/workers/session/${sessionId}`, {
      method: "DELETE",
      headers,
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
