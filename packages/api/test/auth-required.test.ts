import { describe, expect, test } from "bun:test";
import { createWorkerToken } from "../src/workers/tokens";
import { captureLogs, TEST_USER, testApp, workerApi } from "./helpers";

const WEB_ORIGIN = "http://localhost:5173";

/** The routes that answer without a session (design §5). */
const PUBLIC_ROUTES = [
  "GET /health",
  "GET /openapi.json",
  "GET /metrics",
  "GET /auth/status",
  "POST /auth/setup",
  "POST /auth/login",
  "POST /auth/logout",
  "GET /auth/oidc/start",
  "GET /auth/oidc/callback",
];

/** The worker routes, which take the bearer token instead (design §5). */
const WORKER_ROUTES = [
  "POST /jobs/{id}/complete",
  "POST /jobs/{id}/fail",
  "POST /jobs/{id}/release",
  "POST /workers/session",
  "DELETE /workers/session/{id}",
  "POST /workers/session/{id}/claim",
  "POST /workers/session/{id}/heartbeat",
  "POST /workers/session/{id}/report",
  "GET /workers/robots",
  "POST /workers/robots",
  "GET /workers/http-tools",
];

/** The MCP routes: POST takes a personal MCP token instead; GET and DELETE answer 405 to anyone. */
const MCP_ROUTES = ["POST /mcp", "GET /mcp", "DELETE /mcp"];
const MCP_NOT_ALLOWED = ["GET /mcp", "DELETE /mcp"];

type Anon = Awaited<ReturnType<typeof testApp>>["anon"];

/** Every documented route and every registered one, as `METHOD /path`. */
async function routesOf(anon: Anon): Promise<string[]> {
  const doc = (await (await anon.request("/openapi.json")).json()) as {
    paths: Record<string, Record<string, unknown>>;
  };
  const documented = Object.entries(doc.paths).flatMap(([path, ops]) =>
    Object.keys(ops).map((method) => `${method.toUpperCase()} ${path}`),
  );
  const registered = anon.routes
    .filter((r) => r.method !== "ALL")
    .map((r) => `${r.method} ${r.path.replace(/:(\w+)/g, "{$1}")}`);
  return [...new Set([...documented, ...registered])];
}

/** A route's method and its path with every param filled with a random uuid. */
function call(route: string) {
  const [method = "", path = ""] = route.split(" ");
  return { method, path: path.replace(/\{\w+\}/g, () => crypto.randomUUID()) };
}

/** The routes behind the session gate. */
async function dashboardRoutes(anon: Anon) {
  return (await routesOf(anon)).filter(
    (route) =>
      !PUBLIC_ROUTES.includes(route) &&
      !WORKER_ROUTES.includes(route) &&
      !MCP_ROUTES.includes(route),
  );
}

const WORKER_CALLS = WORKER_ROUTES.map(call);

describe("the session gate", () => {
  test("every documented dashboard route answers 401 unauthorized without a cookie", async () => {
    const { anon } = await testApp({ metrics: true });
    const routes = await dashboardRoutes(anon);
    expect(routes).toEqual(
      expect.arrayContaining(["GET /workers", "POST /jobs/ping", "GET /leads/{companyId}"]),
    );
    for (const route of routes) {
      const res = await anon.request(call(route).path, { method: call(route).method });
      expect({ route, status: res.status, body: await res.json() }).toEqual({
        route,
        status: 401,
        body: { error: "unauthorized" },
      });
    }
  });

  test("exactly the public routes answer without a cookie or a token", async () => {
    const { anon } = await testApp({ metrics: true });
    const open: string[] = [];
    for (const route of await routesOf(anon)) {
      const { method, path } = call(route);
      if ((await anon.request(path, { method })).status !== 401) open.push(route);
    }
    expect(open.sort()).toEqual([...PUBLIC_ROUTES, ...MCP_NOT_ALLOWED].sort());
  });

  test("every documented dashboard route gets past the gate with a session", async () => {
    const { anon, app } = await testApp({ metrics: true });
    for (const route of await dashboardRoutes(anon)) {
      const { method, path } = call(route);
      const res = await app.request(path, { method });
      expect({ route, refused: res.status === 401 || res.status >= 500 }).toEqual({
        route,
        refused: false,
      });
    }
  });

  test("the public routes answer without a cookie", async () => {
    const { anon } = await testApp({ metrics: true, setupCode: "ABCDEFGHIJKLMNOPQRST" });
    const json = { "content-type": "application/json" };
    expect((await anon.request("/health")).status).toBe(200);
    expect((await anon.request("/openapi.json")).status).toBe(200);
    expect((await anon.request("/metrics")).status).toBe(200);
    expect((await (await testApp()).anon.request("/metrics")).status).toBe(401);
    expect(await (await anon.request("/auth/status")).json()).toMatchObject({ user: null });
    expect((await anon.request("/auth/logout", { method: "POST" })).status).toBe(204);
    const login = await anon.request("/auth/login", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ email: TEST_USER.email, password: "attention must be paid" }),
    });
    expect(login.status).toBe(200);
    const setup = await anon.request("/auth/setup", {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        code: "ABCDEFGHIJKLMNOPQRST",
        name: "Biff Loman",
        email: "biff@loman.example",
        password: "attention must be paid",
      }),
    });
    expect(await setup.json()).toEqual({ error: "already_set_up" });
  });

  test("worker routes take the bearer token and ignore a session cookie", async () => {
    const { app, db } = await testApp();
    for (const { method, path } of WORKER_CALLS) {
      const res = await app.request(path, { method });
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
    const { token } = await createWorkerToken(db, "loman");
    const claim = await workerApi(app, token, { capabilities: ["job:ping"] }).claim();
    expect(claim.status).toBe(200);
    expect(await claim.json()).toEqual([]);
  });

  test("a dashboard route refuses a worker token", async () => {
    const { anon, db } = await testApp();
    const { token } = await createWorkerToken(db, "loman");
    const res = await anon.request("/workers", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("a second user signed in reaches the dashboard as themselves", async () => {
    const logs = captureLogs();
    const { signIn } = await testApp({ logger: logs.logger });
    const biff = await signIn("Biff Loman", "biff@loman.example");
    expect((await biff.request("/workers")).status).toBe(200);
    expect(logs.records().at(-1)).toMatchObject({ msg: "request", userId: biff.user.id });
  });
});

describe("cross-site requests", () => {
  const ping = (origin?: string) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
    body: JSON.stringify({ message: "hi" }),
  });

  test("a POST with a foreign Origin is 403 forbidden_origin, with the web origin or none it passes", async () => {
    const { app, anon } = await testApp({ webOrigin: WEB_ORIGIN });
    const foreign = await app.request("/jobs/ping", ping("https://evil.example"));
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: "forbidden_origin" });
    for (const origin of ["null", "http://localhost:5174", "https://localhost:5173"]) {
      expect((await app.request("/jobs/ping", ping(origin))).status).toBe(403);
    }
    expect((await anon.request("/auth/login", ping("https://evil.example"))).status).toBe(403);
    expect((await app.request("/jobs/ping", ping(WEB_ORIGIN))).status).toBe(201);
    expect((await app.request("/jobs/ping", ping())).status).toBe(201);
  });

  test("a GET or a worker route with a foreign Origin is not refused for it", async () => {
    const { app, db } = await testApp({ webOrigin: WEB_ORIGIN });
    const { token } = await createWorkerToken(db, "loman");
    const origin = "https://evil.example";
    expect((await app.request("/workers", { headers: { origin } })).status).toBe(200);
    const withOrigin = {
      request: (path: string, init: RequestInit) =>
        app.request(path, { ...init, headers: { ...init.headers, origin } }),
    };
    const claim = await workerApi(withOrigin, token, { capabilities: ["job:ping"] }).claim();
    expect(claim.status).toBe(200);
  });

  test("a 401 to the web origin carries Access-Control-Allow-Origin and Access-Control-Allow-Credentials", async () => {
    const { anon } = await testApp({ webOrigin: WEB_ORIGIN });
    const res = await anon.request("/workers", { headers: { origin: WEB_ORIGIN } });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(WEB_ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });

  test("a preflight from the web origin answers without a cookie", async () => {
    const { anon } = await testApp({ webOrigin: WEB_ORIGIN });
    const res = await anon.request("/leads/summary", {
      method: "OPTIONS",
      headers: {
        origin: WEB_ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(WEB_ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });
});

describe("the request line", () => {
  test("the request line carries userId and never the cookie", async () => {
    const logs = captureLogs();
    const { app, anon, user } = await testApp({ logger: logs.logger });
    await app.request("/workers");
    await anon.request("/workers", { headers: { cookie: "willy_session=not-a-session" } });
    const [signedIn, refused] = logs.records();
    expect(signedIn).toMatchObject({ msg: "request", status: 200, userId: user.id });
    expect(refused).toMatchObject({ msg: "request", status: 401 });
    expect(refused).not.toHaveProperty("userId");
    expect(logs.lines.join("")).not.toContain("linda-loman-test-session-token");
    expect(logs.lines.join("")).not.toContain("not-a-session");
  });
});
