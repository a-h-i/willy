import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { HttpTool } from "@willy/shared/engine";
import { createLogger, silentLogger } from "@willy/shared/log";
import { asc, eq } from "drizzle-orm";
import { httpTools, jobs, workerSessions } from "../../api/src/db/schema";
import { createHttpTool, updateHttpTool } from "../../api/src/http-tools/repo";
import { enqueue } from "../../api/src/jobs/queue";
import { serveOptions } from "../../api/src/serve";
import { createWorkerToken } from "../../api/src/workers/tokens";
import { testApp } from "../../api/test/helpers";
import { type HarnessOptions, runHarness } from "../src/runner";
import { LANE_LIMITS, tool } from "./support";

type Db = Awaited<ReturnType<typeof testApp>>["db"];

const SECRET = "s3cret-value";

let db: Db;
let api: ReturnType<typeof Bun.serve>;
let upstream: ReturnType<typeof Bun.serve>;
let token: string;
let workerId: string;
let answer: () => Response;
let seen: { path: string; search: string; headers: Headers; body: string }[];
let running: { stop: () => void; done: Promise<unknown> }[];
let lines: string[];

beforeEach(async () => {
  const { app, db: appDb } = await testApp();
  db = appDb;
  api = Bun.serve(serveOptions(app, { port: 0 }));
  ({ id: workerId, token } = await createWorkerToken(db, "w"));
  seen = [];
  running = [];
  lines = [];
  answer = () => Response.json({ size: 42 });
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      seen.push({
        path: url.pathname,
        search: url.search,
        headers: request.headers,
        body: await request.text(),
      });
      return answer();
    },
  });
});

afterEach(async () => {
  for (const w of running) w.stop();
  await Promise.all(running.map((w) => w.done));
  await api.stop(true);
  await upstream.stop(true);
});

const lookup = (over: Partial<HttpTool> = {}): HttpTool => ({
  name: "http.lookup",
  description: "Looks a company up",
  inputSchema: { type: "object", properties: { domain: { type: "string" } } },
  sideEffect: false,
  method: "POST",
  url: `http://localhost:${upstream.port}/v1/companies/{{input.domain}}`,
  headers: { Authorization: "Bearer {{secret.LOOKUP_KEY}}" },
  body: '{"domain": "{{input.domain}}"}',
  findingMap: [{ kind: "company.size", value: "/response/body/size", url: "/request/url" }],
  ...over,
});

const secrets: Record<string, string> = { LOOKUP_KEY: SECRET };

function start(over: Partial<HarnessOptions> = {}) {
  const ctl = new AbortController();
  const done = runHarness({
    apiUrl: `http://localhost:${api.port}`,
    token,
    instance: "test-host:1",
    buildVersion: "0.0.0",
    lanes: LANE_LIMITS,
    tools: [],
    connectors: [],
    logger: createLogger({ service: "willy-worker", level: "debug", write: (l) => lines.push(l) }),
    signal: ctl.signal,
    httpTools: { secret: (name) => secrets[name], secretVariable: (name) => `TEST_${name}` },
    ...over,
  });
  const w = { stop: () => ctl.abort(), done };
  running.push(w);
  return w;
}

const enqueueLookup = (domain: string) =>
  enqueue(db, "step", {
    runId: crypto.randomUUID(),
    nodeId: "n1",
    call: { kind: "tool", tool: "http.lookup", input: { domain } },
  });

async function waitFor<T>(check: () => Promise<T | undefined | false>, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition not met");
    await Bun.sleep(20);
  }
}

const jobRow = (id: string) =>
  waitFor(async () => {
    const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
    return row && (row.status === "done" || row.lastError !== null) ? row : undefined;
  });

/** A fetch whose claims wait at most one second, so a drain does not wait out a long poll. */
const shortPolls = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  if (!new URL(String(input)).pathname.endsWith("/claim")) return fetch(input, init);
  const body = { ...JSON.parse(String(init?.body)), waitSeconds: 1 };
  return fetch(input, { ...init, body: JSON.stringify(body) });
}) as typeof fetch;

const sessionRows = () =>
  db
    .select()
    .from(workerSessions)
    .where(eq(workerSessions.workerId, workerId))
    .orderBy(asc(workerSessions.createdAt));

describe("HTTP tools in the harness", () => {
  test("a step sends the rendered request and completes with the mapped findings, never showing the secret", async () => {
    await createHttpTool(db, lookup(), new Date());
    const job = await enqueueLookup("a b");
    start();
    const row = await jobRow(job.id);
    expect(row.status).toBe("done");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe("/v1/companies/a%20b");
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(seen[0]?.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ domain: "a b" });
    const url = `http://localhost:${upstream.port}/v1/companies/a%20b`;
    expect(row.result).toEqual({
      findings: [{ kind: "company.size", value: 42, source: { url }, seenAt: expect.any(String) }],
    });
    expect(JSON.stringify(row.result)).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  test("a response that is not 2xx fails the step naming the status", async () => {
    answer = () => new Response("nope", { status: 503 });
    await createHttpTool(db, lookup(), new Date());
    start();
    const row = await jobRow((await enqueueLookup("acme.com")).id);
    expect(row.lastError).toContain("503");
  });

  test("a request that cannot be rendered fails the step for good, and nothing is sent", async () => {
    await createHttpTool(db, lookup(), new Date());
    start();
    const row = await jobRow((await enqueueLookup("")).id);
    expect(row.status).toBe("failed");
    expect(row.lastError).toContain("input.domain cannot be an empty path segment");
    expect(seen).toHaveLength(0);
  });

  test("a 4xx answer fails the step for good; a 5xx is retried", async () => {
    await createHttpTool(db, lookup(), new Date());
    answer = () => new Response("missing", { status: 404 });
    start();
    const notFound = await jobRow((await enqueueLookup("gone.com")).id);
    expect(notFound.status).toBe("failed");
    expect(notFound.lastError).toContain("404");
    answer = () => new Response("down", { status: 503 });
    const down = await jobRow((await enqueueLookup("acme.com")).id);
    expect(down.status).toBe("queued");
  });

  test("a 429 with Retry-After is retried no sooner than it asks", async () => {
    await createHttpTool(db, lookup(), new Date());
    answer = () => new Response("slow down", { status: 429, headers: { "Retry-After": "600" } });
    start();
    const row = await jobRow((await enqueueLookup("acme.com")).id);
    expect(row.status).toBe("queued");
    expect(row.runAfter.getTime()).toBeGreaterThan(Date.now() + 500_000);
  });

  test("a stop past its grace aborts a request whose answer never comes, and one whose body stalls", async () => {
    for (const stall of ["answer", "body"] as const) {
      let reached!: () => void;
      const arrived = new Promise<void>((resolve) => {
        reached = resolve;
      });
      answer = () => {
        reached();
        if (stall === "answer") return new Promise<Response>(() => {}) as unknown as Response;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"size": '));
          },
        });
        return new Response(body, { headers: { "content-type": "application/json" } });
      };
      await createHttpTool(db, lookup({ name: `http.lookup${stall}` }), new Date());
      const job = await enqueue(db, "step", {
        runId: crypto.randomUUID(),
        nodeId: "n1",
        call: { kind: "tool", tool: `http.lookup${stall}`, input: { domain: "acme.com" } },
      });
      const w = start({ stopGraceMs: 50 });
      await arrived;
      const stoppedAt = Date.now();
      w.stop();
      await w.done;
      expect(Date.now() - stoppedAt).toBeLessThan(5000);
      const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
      expect(row?.status).not.toBe("done");
    }
  });

  test("a redirect is not followed and fails the step naming the status", async () => {
    let reached = 0;
    const other = Bun.serve({
      port: 0,
      fetch: () => {
        reached++;
        return Response.json({ size: 1 });
      },
    });
    try {
      answer = () => Response.redirect(`http://localhost:${other.port}/elsewhere`, 302);
      await createHttpTool(db, lookup(), new Date());
      start();
      const row = await jobRow((await enqueueLookup("acme.com")).id);
      expect(row.lastError).toContain("302");
      expect(reached).toBe(0);
    } finally {
      await other.stop(true);
    }
  });

  test("a response over 1 MiB fails the step", async () => {
    answer = () => new Response("x".repeat(1024 * 1024 + 1));
    await createHttpTool(db, lookup(), new Date());
    start();
    const row = await jobRow((await enqueueLookup("acme.com")).id);
    expect(row.lastError).toContain("1 MiB");
  });

  test("a streamed response over 1 MiB with no length fails the step with the cap", async () => {
    const chunk = new Uint8Array(300 * 1024).fill(120);
    answer = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk);
          },
        }),
      );
    await createHttpTool(db, lookup(), new Date());
    start();
    const row = await jobRow((await enqueueLookup("acme.com")).id);
    expect(row.lastError).toBe("tool http.lookup response is over 1 MiB");
  });

  test("a tool whose secret is unset is left out, with one warning naming it and its variable", async () => {
    await createHttpTool(db, lookup(), new Date());
    await createHttpTool(db, lookup({ name: "http.open", headers: {} }), new Date());
    start({
      httpTools: { secret: () => undefined, secretVariable: (name) => `TEST_${name}` },
      rediscoverMs: 50,
    });
    const [session] = await waitFor(async () => {
      const rows = await sessionRows();
      return rows.length > 0 && rows;
    });
    expect(session?.capabilities).toContain("tool:http.open");
    expect(session?.capabilities).not.toContain("tool:http.lookup");
    await Bun.sleep(300);
    const warnings = lines
      .map((l) => JSON.parse(l) as { level: number; msg: string })
      .filter((r) => r.level === 40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("http.lookup");
    expect(warnings[0]?.msg).toContain("TEST_LOOKUP_KEY");
  });

  test("a stored definition the worker refuses is left out with one warning; the others are offered", async () => {
    await createHttpTool(db, lookup(), new Date());
    const now = new Date();
    const bad = lookup({
      name: "http.bad",
      url: "https://api.example.com/?k={{secret.LOOKUP_KEY}}",
    });
    await db.insert(httpTools).values({ ...bad, createdAt: now, updatedAt: now });
    start({ rediscoverMs: 50 });
    const [session] = await waitFor(async () => {
      const rows = await sessionRows();
      return rows.length > 0 && rows;
    });
    expect(session?.capabilities).toContain("tool:http.lookup");
    expect(session?.capabilities).not.toContain("tool:http.bad");
    await Bun.sleep(300);
    const warnings = lines
      .map((l) => JSON.parse(l) as { level: number; msg: string })
      .filter((r) => r.level === 40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("http.bad");
    expect(warnings[0]?.msg).not.toContain("http.lookup");
  });

  test("an edited definition replaces the old one after rediscovery", async () => {
    const saved = await createHttpTool(db, lookup(), new Date());
    if (saved === "name_taken") throw new Error("taken");
    start({ rediscoverMs: 100, fetch: shortPolls });
    await waitFor(async () => (await sessionRows()).length === 1);
    const v2 = lookup({ url: `http://localhost:${upstream.port}/v2/{{input.domain}}` });
    await updateHttpTool(db, saved.id, v2, new Date());
    await waitFor(async () => (await sessionRows()).length === 2);
    const row = await jobRow((await enqueueLookup("acme.com")).id);
    expect(row.status).toBe("done");
    expect(seen.map((s) => s.path)).toEqual(["/v2/acme.com"]);
  });

  test("without the option no HTTP tool is fetched", async () => {
    await createHttpTool(db, lookup(), new Date());
    const paths: string[] = [];
    const recording = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      paths.push(new URL(String(input)).pathname);
      return fetch(input, init);
    }) as typeof fetch;
    start({ httpTools: undefined, fetch: recording, tools: [tool("t")] });
    const [session] = await waitFor(async () => {
      const rows = await sessionRows();
      return rows.length > 0 && rows;
    });
    expect(session?.capabilities).not.toContain("tool:http.lookup");
    expect(paths).not.toContain("/workers/http-tools");
  });

  test("a code tool may not use the http. prefix", async () => {
    const done = runHarness({
      apiUrl: `http://localhost:${api.port}`,
      token,
      instance: "test-host:1",
      buildVersion: "0.0.0",
      lanes: LANE_LIMITS,
      tools: [tool("http.mine")],
      connectors: [],
      logger: silentLogger,
    });
    await expect(done).rejects.toThrow("http.mine");
  });
});
