import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Finding, StepResult } from "@willy/shared/engine";
import { createLogger, silentLogger } from "@willy/shared/log";
import { asc, desc, eq, sql } from "drizzle-orm";
import { issues, jobs, workerSessions } from "../../api/src/db/schema";
import { issueRecorder } from "../../api/src/issues/record";
import { claimLeases, enqueue } from "../../api/src/jobs/queue";
import { serveOptions } from "../../api/src/serve";
import { createWorkerToken } from "../../api/src/workers/tokens";
import { testApp, testDb } from "../../api/test/helpers";
import { ollamaConnector } from "../src/connectors/ollama";
import { type Connector, type JsonRequest, LlmOutputError } from "../src/connectors/provider";
import { CapabilityUnavailable, QuotaExhausted } from "../src/quota";
import { FinalFailure, RetryLater } from "../src/retry";
import { type HarnessOptions, runHarness } from "../src/runner";
import type { Tool } from "../src/steps/tool";
import {
  declaration,
  fakeFactory,
  LANE_LIMITS,
  llmFactory,
  NO_FINDINGS,
  tool,
  untilAborted,
} from "./support";

type Db = Awaited<ReturnType<typeof testApp>>["db"];
type JobRow = {
  id: string;
  type: string;
  status: string;
  attempts: number;
  lastError: string | null;
  result: unknown;
  payload: unknown;
  connector: string | null;
};
type Call =
  | "identify"
  | "claim"
  | "heartbeat"
  | "report"
  | "close"
  | "complete"
  | "fail"
  | "release";
type FetchArgs = Parameters<typeof fetch>;
type Claim = { want: string[]; with: string[]; max: number };

let db: Db;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let workerId: string;
let token: string;
let running: { stop: () => void; done: Promise<unknown> }[] = [];
/** Gates of held tools, opened in teardown so a failed test never leaves a job waiting. */
let gates: (() => void)[] = [];
let revoke: () => Promise<Response>;

async function serve(lifetimes: { heartbeatSeconds?: number; leaseSeconds?: number } = {}) {
  const { app, db: appDb } = await testApp({
    ...lifetimes,
    issues: issueRecorder(await testDb(), silentLogger),
  });
  db = appDb;
  server = Bun.serve(serveOptions(app, { port: 0 }));
  baseUrl = `http://localhost:${server.port}`;
  ({ id: workerId, token } = await createWorkerToken(db, "w"));
  revoke = async () => app.request(`/workers/${workerId}/revoke`, { method: "POST" });
}

async function reserve(lifetimes: { heartbeatSeconds?: number; leaseSeconds?: number }) {
  await server.stop(true);
  await serve(lifetimes);
}

beforeEach(async () => {
  await serve();
});

afterEach(async () => {
  for (const open of gates) open();
  gates = [];
  for (const w of running) w.stop();
  await Promise.all(running.map((w) => w.done));
  running = [];
  await server.stop(true);
});

const options = (over: Partial<HarnessOptions> = {}): HarnessOptions => ({
  apiUrl: baseUrl,
  token,
  instance: "test-host:1",
  buildVersion: "0.0.0",
  lanes: LANE_LIMITS,
  tools: [tool("t")],
  connectors: [],
  logger: silentLogger,
  ...over,
});

/** The protocol call a request makes, from its path and method. */
function callOf(input: FetchArgs[0], init?: FetchArgs[1]): Call | undefined {
  const path = new URL(String(input)).pathname;
  if (path === "/workers/session") return "identify";
  const session = path.match(/^\/workers\/session\/[^/]+(?:\/(claim|heartbeat|report))?$/);
  if (session)
    return (session[1] as Call | undefined) ?? (init?.method === "DELETE" ? "close" : undefined);
  return path.match(/^\/jobs\/[^/]+\/(complete|fail|release)$/)?.[1] as Call | undefined;
}

/** A fetch that lets `on` answer a call, or passes it to the API when `on` returns undefined. */
const intercept = (
  on: (
    call: Call | undefined,
    input: FetchArgs[0],
    init?: FetchArgs[1],
  ) => Promise<Response> | undefined,
): typeof fetch =>
  ((input: FetchArgs[0], init?: FetchArgs[1]) =>
    on(callOf(input, init), input, init) ?? fetch(input, init)) as typeof fetch;

/** A reply that never comes; the request rejects when its signal aborts, as fetch does. */
const hang = (init?: FetchArgs[1]) =>
  new Promise<Response>((_resolve, reject) =>
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
  );

/** A fetch that records each call and its JSON body. */
function recording() {
  const calls: { call: Call | undefined; body: unknown }[] = [];
  const doFetch = intercept((call, _input, init) => {
    calls.push({ call, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return undefined;
  });
  const of = (call: Call) => calls.filter((c) => c.call === call);
  const claims = () => of("claim").map((c) => c.body as Claim);
  return { calls, of, claims, doFetch };
}

const listJobs = (): Promise<JobRow[]> =>
  db
    .select({
      id: jobs.id,
      type: jobs.type,
      status: jobs.status,
      attempts: jobs.attempts,
      lastError: jobs.lastError,
      result: jobs.result,
      payload: jobs.payload,
      connector: jobs.connector,
    })
    .from(jobs)
    .orderBy(desc(jobs.updatedAt));

const sessionRows = () =>
  db
    .select()
    .from(workerSessions)
    .where(eq(workerSessions.workerId, workerId))
    .orderBy(asc(workerSessions.createdAt));

/** A `step` job calling the tool, as the engine enqueues it. */
const enqueueStep = (name: string, input: Record<string, unknown> = {}) =>
  enqueue(db, "step", {
    runId: crypto.randomUUID(),
    nodeId: "n1",
    call: { kind: "tool", tool: name, input },
  });

const messageOf = (job: JobRow) =>
  (job.payload as { call: { input: { message: string } } }).call.input.message;

async function until(check: (jobs: JobRow[]) => boolean, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const jobs = await listJobs();
    if (check(jobs)) return jobs;
    await Bun.sleep(50);
  }
  throw new Error("condition not met");
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 4000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await Bun.sleep(10);
  }
}

async function issuesFiled() {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && (await db.select().from(issues)).length === 0) {
    await Bun.sleep(50);
  }
  await Bun.sleep(200);
  return db.select().from(issues);
}

function start(over: Partial<HarnessOptions> = {}) {
  const ctl = new AbortController();
  const done = runHarness(options({ signal: ctl.signal, ...over }));
  const w = { stop: () => ctl.abort(), done };
  running.push(w);
  return w;
}

const endSessions = () =>
  db.execute(
    sql`UPDATE worker_sessions SET ended_at = now(), end_reason = 'expired' WHERE ended_at IS NULL`,
  );

/** A promise with its resolver. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("harness runtime", () => {
  test("a ping job completes end to end", async () => {
    await enqueue(db, "ping", { message: "hello" });
    const w = start();
    const [job] = await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    expect(await w.done).toBe("stopped");
    expect(job?.result).toMatchObject({ echoed: "hello" });
  });

  test("a tool step runs the tool on the call's input and completes with its result", async () => {
    await enqueueStep("t", { message: "hi" });
    let seen: unknown;
    const w = start({
      tools: [
        tool("t", async (input) => {
          seen = input;
          return { findings: [], usage: { seconds: 1 } };
        }),
      ],
    });
    const [job] = await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(seen).toEqual({ message: "hi" });
    expect(job?.result).toEqual({ findings: [], usage: { seconds: 1 } });
  });

  test("debug lines are dropped at info level", async () => {
    await enqueue(db, "ping", { message: "hello" });
    const lines: string[] = [];
    const logger = createLogger({ service: "willy-worker", write: (l) => lines.push(l) });
    const w = start({ logger });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    const records = lines.map((l) => JSON.parse(l) as { level: number; msg: string });
    expect(records.map((r) => r.msg)).toEqual([
      "worker started",
      "lane has no capabilities",
      "lane has no capabilities",
      "lane has no capabilities",
      "worker stopped",
    ]);
    expect(records.every((r) => r.level >= 30)).toBe(true);
  });

  test("a step requiring an unoffered tool stays queued until a harness offering it leases and completes it", async () => {
    await enqueueStep("dnsx", { message: "dns" });
    await enqueueStep("t", { message: "p" });
    const first = start();
    const queued = await until((js) => js.some((j) => messageOf(j) === "p" && j.status === "done"));
    await Bun.sleep(300);
    first.stop();
    await first.done;
    expect((await listJobs()).find((j) => messageOf(j) === "dns")?.status).toBe("queued");
    expect(queued).toHaveLength(2);
    const second = start({ tools: [tool("dnsx")] });
    await until((js) => js.every((j) => j.status === "done"));
    second.stop();
    await second.done;
  });

  test("a throwing tool reports fail and the job is retried", async () => {
    await enqueueStep("t");
    const w = start({
      tools: [
        tool("t", async () => {
          throw new Error("boom");
        }),
      ],
    });
    const [job] = await until((js) => js.some((j) => j.lastError === "boom"));
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "queued", attempts: 1, lastError: "boom" });
  });

  test("a tool asking to retry later fails the attempt and requeues the job no sooner than asked", async () => {
    await enqueueStep("t");
    const retryAt = new Date(Date.now() + 5 * 60_000);
    const w = start({
      tools: [
        tool("t", async () => {
          throw new RetryLater("robots.txt unavailable", retryAt);
        }),
      ],
    });
    const [job] = await until((js) => js.some((j) => j.lastError === "robots.txt unavailable"));
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "queued", attempts: 1 });
    const [row] = await db.select({ runAfter: jobs.runAfter }).from(jobs);
    expect(row?.runAfter.toISOString()).toBe(retryAt.toISOString());
  });

  test("a tool failing for good ends the job as failed with attempts left", async () => {
    await enqueueStep("t");
    const w = start({
      tools: [
        tool("t", async () => {
          throw new FinalFailure("empty brief");
        }),
      ],
    });
    const [job] = await until((js) => js.some((j) => j.lastError === "empty brief"));
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "failed", attempts: 1 });
  });

  test("a throwing side-effect tool fails its job for good with attempts left", async () => {
    await enqueueStep("t");
    const throwing = tool("t", async () => {
      throw new Error("boom");
    });
    const w = start({
      tools: [{ ...throwing, declaration: { ...throwing.declaration, sideEffect: true } }],
    });
    const [job] = await until((js) => js.some((j) => j.lastError === "boom"));
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "failed", attempts: 1 });
  });

  test("the harness identifies with protocol 3, its tool declarations and its models", async () => {
    await enqueue(db, "ping", { message: "p" });
    const api = recording();
    const w = start({
      fetch: api.doFetch,
      instance: "loman-host:4242",
      buildVersion: "0.9.1-salesman",
      lanes: { ...LANE_LIMITS, deterministic: 3 },
      tools: [tool("httpx"), tool("search", undefined, "metered_api")],
      connectors: [fakeFactory("gemini", ["m"]), fakeFactory("ollama", ["qwen3"])],
    });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(api.of("identify")).toHaveLength(1);
    const [row] = await sessionRows();
    expect(row).toMatchObject({
      instance: "loman-host:4242",
      buildVersion: "0.9.1-salesman",
      protocolVersion: 3,
    });
    expect(api.of("identify")[0]?.body).toMatchObject({
      protocolVersion: 3,
      tools: [declaration("httpx"), declaration("search", "metered_api")],
    });
    expect(row?.lanes).toEqual([
      {
        lane: "deterministic",
        limit: 3,
        capabilities: ["job:ping", "tool:httpx"],
      },
      { lane: "local_llm", limit: 1, capabilities: ["llm:ollama:qwen3:latest"] },
      { lane: "remote_llm", limit: 2, capabilities: ["llm:gemini:m"] },
      { lane: "metered_api", limit: 4, capabilities: ["tool:search"] },
    ]);
    expect(row?.capabilities).toEqual(
      expect.arrayContaining([
        "job:ping",
        "tool:httpx",
        "tool:search",
        "llm:gemini:m",
        "llm:ollama:qwen3:latest",
      ]),
    );
  });

  test("the models a real connector lists are offered as llm capabilities", async () => {
    await enqueue(db, "ping", { message: "p" });
    const ollama = Bun.serve({
      port: 0,
      fetch: () => Response.json({ models: [{ name: "qwen3:32b" }, { name: "llama3" }] }),
    });
    try {
      const w = start({ connectors: [ollamaConnector({ baseUrl: String(ollama.url) })] });
      await until((js) => js.some((j) => j.status === "done"));
      w.stop();
      await w.done;
      const [row] = await sessionRows();
      expect(row?.lanes).toContainEqual({
        lane: "local_llm",
        limit: 1,
        capabilities: ["llm:ollama:qwen3:32b", "llm:ollama:llama3:latest"],
      });
    } finally {
      await ollama.stop(true);
    }
  });

  test("a metered tool whose lane is off is not offered and identify succeeds", async () => {
    await enqueueStep("search", { message: "s" });
    await enqueueStep("t", { message: "p" });
    const api = recording();
    const w = start({
      fetch: api.doFetch,
      lanes: { ...LANE_LIMITS, metered_api: 0 },
      tools: [tool("t"), tool("search", undefined, "metered_api")],
    });
    await until((js) => js.some((j) => messageOf(j) === "p" && j.status === "done"));
    await Bun.sleep(300);
    w.stop();
    await w.done;
    const [row] = await sessionRows();
    expect(row?.capabilities).not.toContain("tool:search");
    expect(row?.lanes).toContainEqual({ lane: "metered_api", limit: 0, capabilities: [] });
    const identified = api.of("identify")[0]?.body as { tools: { name: string }[] };
    expect(identified.tools.map((t) => t.name)).toEqual(["t"]);
    expect((await listJobs()).find((j) => messageOf(j) === "s")?.status).toBe("queued");
  });

  test("an unreachable connector is reported and the harness runs without its models", async () => {
    await enqueue(db, "ping", { message: "p" });
    const down = () => ({
      name: "ollama",
      listModels: () => Promise.reject(new Error("connection refused")),
      generateJson: () => Promise.reject(new Error("unused")),
    });
    const w = start({ connectors: [down] });
    await until((js) => js.some((j) => j.status === "done"));
    expect(await issuesFiled()).toMatchObject([{ kind: "llm_unreachable", source: "worker" }]);
    w.stop();
    await w.done;
  });

  test("identify is retried with backoff while the API is unreachable, then the harness runs", async () => {
    await enqueue(db, "ping", { message: "p" });
    let failures = 2;
    const flaky = intercept((call) =>
      call === "identify" && failures-- > 0
        ? Promise.reject(new TypeError("connection refused"))
        : undefined,
    );
    const sleeps: number[] = [];
    const w = start({ fetch: flaky, sleep: async (ms) => void sleeps.push(ms) });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(sleeps.slice(0, 2)).toEqual([1000, 2000]);
  });

  test("an identify that never answers is given up after its timeout and retried, then the harness runs", async () => {
    await enqueue(db, "ping", { message: "p" });
    let identifies = 0;
    const hanging = intercept((call, _input, init) =>
      call === "identify" && ++identifies === 1 ? hang(init) : undefined,
    );
    const sleeps: number[] = [];
    const w = start({
      fetch: hanging,
      identifyTimeoutMs: 50,
      sleep: async (ms) => void sleeps.push(ms),
    });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    expect(await w.done).toBe("stopped");
    expect(identifies).toBe(2);
    expect(sleeps[0]).toBe(1000);
  });

  test("an identify whose answer stops halfway is given up after its timeout and retried", async () => {
    await enqueue(db, "ping", { message: "p" });
    let identifies = 0;
    const halfway = intercept((call, _input, init) =>
      call === "identify" && ++identifies === 1
        ? Promise.resolve(
            new Response(
              new ReadableStream({
                start: (c) => {
                  c.enqueue(new TextEncoder().encode("{"));
                  init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
                },
              }),
            ),
          )
        : undefined,
    );
    const w = start({ fetch: halfway, identifyTimeoutMs: 50, sleep: async () => {} });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    expect(await w.done).toBe("stopped");
  });

  test("claim is retried with backoff when the API is down", async () => {
    await enqueue(db, "ping", { message: "p" });
    let failures = 2;
    const flaky = intercept((call) =>
      call === "claim" && failures-- > 0
        ? Promise.reject(new TypeError("connection refused"))
        : undefined,
    );
    const sleeps: number[] = [];
    const w = start({ fetch: flaky, sleep: async (ms) => void sleeps.push(ms) });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(sleeps.slice(0, 2)).toEqual([1000, 2000]);
  });

  test("an identify the API refuses with 400 stops the harness as rejected after one try", async () => {
    let identifies = 0;
    const counting = intercept((call) => {
      if (call !== "identify") return undefined;
      identifies++;
      return Promise.resolve(
        Response.json({ error: "invalid_request", issues: [] }, { status: 400 }),
      );
    });
    const outcome = await Promise.race([
      runHarness(options({ fetch: counting })),
      Bun.sleep(3000).then(() => "timed out"),
    ]);
    expect(outcome).toBe("rejected");
    expect(identifies).toBe(1);
  });

  test("a re-identify the API refuses with 400 stops the harness as rejected", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    let identifies = 0;
    const refuseSecond = intercept((call) => {
      if (call !== "identify" || identifies++ === 0) return undefined;
      return Promise.resolve(
        Response.json({ error: "invalid_request", issues: [] }, { status: 400 }),
      );
    });
    const { done } = start({ fetch: refuseSecond });
    await waitFor(async () => (await sessionRows()).length === 1);
    await endSessions();
    const outcome = await Promise.race([done, Bun.sleep(4000).then(() => "timed out")]);
    expect(outcome).toBe("rejected");
    expect(identifies).toBe(2);
  });

  test("401 stops the harness as unauthorized; 426 stops it as unsupported_version", async () => {
    await revoke();
    expect(await runHarness(options())).toBe("unauthorized");
    const old = intercept((call) =>
      call === "identify"
        ? Promise.resolve(
            Response.json({ error: "unsupported_version", supported: [2] }, { status: 426 }),
          )
        : undefined,
    );
    expect(await runHarness(options({ fetch: old }))).toBe("unsupported_version");
  });

  test("every request to the API refuses redirects", async () => {
    await enqueue(db, "ping", { message: "p" });
    const redirects = new Set<string | undefined>();
    const watching = intercept((_call, _input, init) => {
      redirects.add(init?.redirect);
      return undefined;
    });
    const w = start({ fetch: watching });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect([...redirects]).toEqual(["error"]);
  });

  test("a token revoked mid-job aborts the tool and stops the harness", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 3 });
    await enqueueStep("t");
    let aborted = false;
    const { done } = start({
      tools: [
        tool(
          "t",
          untilAborted(
            () => (aborted = true),
            () => revoke(),
          ),
        ),
      ],
    });
    const outcome = await Promise.race([done, Bun.sleep(3000).then(() => "timed out")]);
    expect(outcome).toBe("unauthorized");
    expect(aborted).toBe(true);
    expect((await listJobs())[0]?.status).toBe("leased");
  });

  test("a clean stop closes the session after its jobs finish", async () => {
    await enqueueStep("t");
    const started = gate();
    const w = start({
      tools: [
        tool("t", async () => {
          started.open();
          await Bun.sleep(300);
          return NO_FINDINGS;
        }),
      ],
    });
    await started.opened;
    w.stop();
    expect(await w.done).toBe("stopped");
    expect((await listJobs())[0]?.status).toBe("done");
    const rows = await sessionRows();
    expect(rows.map((r) => r.endReason)).toEqual(["closed"]);
  });

  test("a stop while a job never finishes aborts it after the grace period, returns it to the queue and closes the session", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 3 });
    await enqueueStep("t");
    const started = gate();
    let aborted = false;
    const w = start({
      stopGraceMs: 500,
      tools: [
        tool("t", async (input, ctx) => {
          await untilAborted(
            () => (aborted = true),
            async () => started.open(),
          )(input, ctx);
          ctx.signal.throwIfAborted();
          return NO_FINDINGS;
        }),
      ],
    });
    await started.opened;
    w.stop();
    const outcome = await Promise.race([w.done, Bun.sleep(4000).then(() => "timed out")]);
    const rows = await sessionRows();
    const [job] = await listJobs();
    expect({ outcome, aborted, job: job?.status, ended: rows.map((r) => r.endReason) }).toEqual({
      outcome: "stopped",
      aborted: true,
      job: "queued",
      ended: ["closed"],
    });
  });

  test("a job whose tool fails with its own error after the grace period reports that failure", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 3 });
    await enqueueStep("t");
    const started = gate();
    const w = start({
      stopGraceMs: 500,
      tools: [
        tool("t", async (input, ctx) => {
          await untilAborted(
            () => {},
            async () => started.open(),
          )(input, ctx);
          throw new Error("send refused by the server");
        }),
      ],
    });
    await started.opened;
    w.stop();
    expect(await Promise.race([w.done, Bun.sleep(4000).then(() => "timed out")])).toBe("stopped");
    expect((await listJobs())[0]).toMatchObject({
      attempts: 1,
      lastError: "send refused by the server",
    });
  });

  test("a job whose tool returns after the grace period reports its result", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 3 });
    await enqueueStep("t");
    const started = gate();
    const w = start({
      stopGraceMs: 500,
      tools: [
        tool(
          "t",
          untilAborted(
            () => {},
            async () => started.open(),
          ),
        ),
      ],
    });
    await started.opened;
    w.stop();
    expect(await Promise.race([w.done, Bun.sleep(4000).then(() => "timed out")])).toBe("stopped");
    expect((await listJobs())[0]).toMatchObject({ status: "done", attempts: 1 });
  });

  test("a stop while the API is unreachable still ends as stopped", async () => {
    const down = intercept(() => Promise.reject(new TypeError("connection refused")));
    const w = start({ fetch: down });
    await Bun.sleep(50);
    w.stop();
    expect(await w.done).toBe("stopped");
  });
});

describe("session heartbeats", () => {
  test("a running job not in the heartbeat's held is aborted and not reported", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueueStep("t");
    const api = recording();
    let aborted = false;
    const w = start({
      fetch: api.doFetch,
      tools: [
        tool(
          "t",
          untilAborted(
            () => (aborted = true),
            () => db.execute(sql`UPDATE jobs SET leased_by_session = NULL`),
          ),
        ),
      ],
    });
    await waitFor(() => aborted, 4000);
    await Bun.sleep(100);
    w.stop();
    await w.done;
    expect([...api.of("complete"), ...api.of("fail"), ...api.of("release")]).toEqual([]);
    expect((await listJobs())[0]?.lastError).toBeNull();
  });

  test("a job held in one reply while its claim response is on the way is not released", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueueStep("t");
    const api = recording();
    const replied = gate();
    const deliver = gate();
    const leased = gate();
    let claims = 0;
    let leasedInClaim = 0;
    let heldBeat = false;
    const ordered = intercept((call, input, init) => {
      if (call === "claim" && claims++ === 0) {
        return fetch(input, { ...init, signal: undefined }).then(async (res) => {
          leasedInClaim = ((await res.clone().json()) as unknown[]).length;
          leased.open();
          await deliver.opened;
          return res;
        });
      }
      if (call === "heartbeat" && !heldBeat && claims > 0) {
        heldBeat = true;
        return leased.opened
          .then(() => api.doFetch(input, init))
          .then((res) => {
            setTimeout(replied.open, 0);
            return res;
          });
      }
      return api.doFetch(input, init);
    });
    const w = start({ fetch: ordered });
    await replied.opened;
    await Bun.sleep(0);
    deliver.open();
    const [job] = await until((js) => js[0]?.status === "done", 5000);
    w.stop();
    await w.done;
    expect(leasedInClaim).toBe(1);
    expect(job?.attempts).toBe(1);
    expect(api.of("release")).toEqual([]);
  }, 10_000);

  test("a held job the harness is not running is released", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    const { id } = await enqueueStep("dnsx");
    const api = recording();
    const w = start({ fetch: api.doFetch });
    await waitFor(async () => (await sessionRows()).length === 1);
    const [session] = await sessionRows();
    const leased = await claimLeases(db, { id: session?.id ?? "" }, ["tool:dnsx"], [], 1, 5);
    expect(leased.map((j) => j.id)).toEqual([id]);
    const [job] = await until((js) => js[0]?.status === "queued", 5000);
    const heartbeats = api.of("heartbeat").length;
    w.stop();
    await w.done;
    expect(job).toMatchObject({
      attempts: 0,
      lastError: "released: not running on this worker",
    });
    expect(heartbeats).toBeGreaterThanOrEqual(2);
    expect(api.of("release")).toHaveLength(1);
  }, 10_000);

  test("a job claimed after the heartbeat was sent is not aborted by that heartbeat's reply", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    const answered = gate();
    const deliver = gate();
    let beats = 0;
    const holding = intercept((call, input, init) => {
      if (call !== "heartbeat" || beats++ > 0) return undefined;
      return fetch(input, init).then(async (res) => {
        answered.open();
        await deliver.opened;
        return res;
      });
    });
    const started = gate();
    let aborted = false;
    const w = start({
      fetch: holding,
      tools: [
        tool("t", async (_input, ctx) => {
          started.open();
          await Bun.sleep(1500);
          aborted = ctx.signal.aborted;
          return NO_FINDINGS;
        }),
      ],
    });
    await answered.opened;
    await enqueueStep("t");
    await started.opened;
    deliver.open();
    await until((js) => js[0]?.status === "done");
    w.stop();
    await w.done;
    expect(aborted).toBe(false);
  }, 10_000);

  test("a 410 on any call aborts running jobs, the harness identifies again and keeps working", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueueStep("t", { message: "first" });
    let aborted = false;
    let calls = 0;
    const w = start({
      tools: [
        tool("t", async (input, ctx) => {
          if (calls++ > 0) return NO_FINDINGS;
          return untilAborted(() => (aborted = true), endSessions)(input, ctx);
        }),
      ],
    });
    await waitFor(() => aborted, 4000);
    await enqueueStep("t", { message: "second" });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(await sessionRows()).toHaveLength(2);
  }, 10_000);

  test("concurrent 410s open exactly one new session", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueueStep("t");
    const ended = gate();
    const refused: Promise<unknown>[] = [];
    const both = gate();
    const held = intercept((call, input, init) => {
      if (call !== "complete" && call !== "heartbeat") return undefined;
      return ended.opened.then(async () => {
        const res = await fetch(input, init);
        if (res.status !== 410) return res;
        refused.push(Promise.resolve());
        if (refused.length >= 2) both.open();
        await both.opened;
        return res;
      });
    });
    const w = start({ fetch: held });
    await waitFor(async () => (await sessionRows()).length === 1);
    await until((js) => js[0]?.status === "leased");
    await Bun.sleep(200);
    await endSessions();
    ended.open();
    await waitFor(() => refused.length >= 2, 4000);
    await waitFor(async () => (await sessionRows()).length === 2);
    await Bun.sleep(500);
    w.stop();
    await w.done;
    expect(await sessionRows()).toHaveLength(2);
  }, 10_000);

  test("heartbeats failing past the local deadline abort every job and the harness identifies again", async () => {
    await reserve({ heartbeatSeconds: 2, leaseSeconds: 3 });
    await enqueueStep("t");
    let down = true;
    const api = recording();
    const failing = intercept((call, input, init) => {
      if (call === "heartbeat" && down) return Promise.reject(new TypeError("down"));
      return api.doFetch(input, init);
    });
    let aborted = false;
    const w = start({
      fetch: failing,
      tools: [
        tool(
          "t",
          untilAborted(() => {
            aborted = true;
            down = false;
          }),
        ),
      ],
    });
    await waitFor(() => aborted, 5000);
    await waitFor(async () => (await sessionRows()).length === 2);
    await Bun.sleep(100);
    w.stop();
    await w.done;
    expect(api.of("complete")).toEqual([]);
  }, 10_000);

  test("a harness whose clock is 10 minutes ahead of the API keeps its session", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 2 });
    await enqueueStep("t");
    const api = recording();
    const w = start({
      fetch: api.doFetch,
      now: () => Date.now() + 600_000,
      tools: [
        tool("t", async () => {
          await Bun.sleep(3500);
          return NO_FINDINGS;
        }),
      ],
    });
    await until((js) => js[0]?.status === "done", 6000);
    w.stop();
    await w.done;
    expect(api.of("heartbeat").length).toBeGreaterThanOrEqual(3);
    expect(await sessionRows()).toHaveLength(1);
  }, 10_000);

  test("a long-poll that returns after a renew starts no tool", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 10 });
    await enqueueStep("t");
    const renewed = gate();
    const api = recording();
    let first = true;
    const holding = intercept((call, input, init) => {
      if (call !== "claim" || !first) return api.doFetch(input, init);
      first = false;
      return fetch(input, { ...init, signal: undefined }).then(async (res) => {
        await renewed.opened;
        return res;
      });
    });
    let handled = 0;
    const w = start({
      fetch: holding,
      tools: [
        tool("t", async () => {
          handled++;
          return NO_FINDINGS;
        }),
      ],
    });
    await until((js) => js[0]?.status === "leased");
    await endSessions();
    await waitFor(async () => (await sessionRows()).length === 2);
    renewed.open();
    await Bun.sleep(300);
    w.stop();
    await w.done;
    expect(handled).toBe(0);
    expect([...api.of("complete"), ...api.of("fail")]).toEqual([]);
  }, 10_000);

  test("a job whose tool has settled is neither aborted nor released while its complete is in flight", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueue(db, "ping", { message: "p" });
    const api = recording();
    const slowComplete = intercept((call, input, init) => {
      if (call !== "complete") return api.doFetch(input, init);
      return Bun.sleep(2500).then(() => api.doFetch(input, init));
    });
    const w = start({ fetch: slowComplete });
    const [job] = await until((js) => js[0]?.status === "done", 6000);
    w.stop();
    await w.done;
    expect(job?.result).toMatchObject({ echoed: "p" });
    expect(api.of("heartbeat").length).toBeGreaterThanOrEqual(2);
    expect(api.of("release")).toEqual([]);
  }, 10_000);

  test("a slow heartbeat is never overlapped by the next one", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 3 });
    await enqueueStep("t");
    let inFlight = 0;
    let maxInFlight = 0;
    let beats = 0;
    const slowHeartbeats = intercept((call, input, init) => {
      if (call !== "heartbeat") return undefined;
      inFlight++;
      beats++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return Bun.sleep(1100).then(() => {
        inFlight--;
        return fetch(input, init);
      });
    });
    const w = start({
      fetch: slowHeartbeats,
      tools: [
        tool("t", async () => {
          await Bun.sleep(3500);
          return NO_FINDINGS;
        }),
      ],
    });
    await until((js) => js.some((j) => j.status === "done"), 6000);
    w.stop();
    await w.done;
    expect(beats).toBeGreaterThan(1);
    expect(maxInFlight).toBe(1);
  }, 10_000);

  test("a job survives one failed heartbeat when the retry succeeds", async () => {
    await reserve({ heartbeatSeconds: 2, leaseSeconds: 10 });
    await enqueueStep("t");
    let beats = 0;
    const failOnce = intercept((call) =>
      call === "heartbeat" && beats++ === 0 ? Promise.reject(new TypeError("down")) : undefined,
    );
    let aborted = false;
    const w = start({
      fetch: failOnce,
      tools: [
        tool("t", async (_input, ctx) => {
          await waitFor(() => beats >= 2, 9000);
          await Bun.sleep(100);
          aborted = ctx.signal.aborted;
          return NO_FINDINGS;
        }),
      ],
    });
    await until((js) => js.some((j) => j.status === "done"), 12_000);
    w.stop();
    await w.done;
    expect(beats).toBeGreaterThanOrEqual(2);
    expect(aborted).toBe(false);
    expect(await sessionRows()).toHaveLength(1);
  }, 15_000);
});

/** Tools held until `release`, counting the most calls of each tool running at once. */
function heldTools(lanes: Record<string, "deterministic" | "metered_api">) {
  const release = gate();
  gates.push(release.open);
  const active = new Map<string, number>();
  const most = new Map<string, number>();
  const tools = Object.entries(lanes).map(([name, lane]) =>
    tool(
      name,
      async () => {
        const now = (active.get(name) ?? 0) + 1;
        active.set(name, now);
        most.set(name, Math.max(most.get(name) ?? 0, now));
        await release.opened;
        active.set(name, (active.get(name) ?? 1) - 1);
        return NO_FINDINGS;
      },
      lane,
    ),
  );
  return { tools, release: release.open, active: (t: string) => active.get(t) ?? 0, most };
}

describe("lanes", () => {
  test("a metered tool counts against metered_api, never deterministic", async () => {
    const held = heldTools({ meter: "metered_api", plain: "deterministic" });
    const w = start({
      tools: held.tools,
      lanes: { ...LANE_LIMITS, deterministic: 1, metered_api: 1 },
    });
    await enqueueStep("meter");
    await waitFor(() => held.active("meter") === 1);
    await enqueueStep("plain");
    await waitFor(() => held.active("plain") === 1);
    held.release();
    await until((js) => js.length === 2 && js.every((j) => j.status === "done"));
    w.stop();
    await w.done;
  });

  test("no lane runs more than its limit", async () => {
    for (let i = 0; i < 5; i++) await enqueueStep("held", { message: `p${i}` });
    const held = heldTools({ held: "deterministic" });
    const w = start({ tools: held.tools, lanes: { ...LANE_LIMITS, deterministic: 2 } });
    await waitFor(() => held.active("held") === 2);
    await Bun.sleep(300);
    held.release();
    await until((js) => js.length === 5 && js.every((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(held.most.get("held")).toBe(2);
  });

  test("a full lane does not stop another lane claiming", async () => {
    const held = heldTools({ held: "deterministic" });
    const w = start({
      tools: [...held.tools, tool("meter", undefined, "metered_api")],
      lanes: { ...LANE_LIMITS, deterministic: 1, metered_api: 1 },
    });
    await enqueueStep("held");
    await waitFor(() => held.active("held") === 1);
    await enqueueStep("meter", { message: "m" });
    await until((js) => js.some((j) => messageOf(j) === "m" && j.status === "done"));
    held.release();
    w.stop();
    await w.done;
  });

  test("with deterministic off its tools are not offered and the other lanes still run their jobs", async () => {
    await enqueueStep("t", { message: "p" });
    await enqueueStep("meter", { message: "m" });
    const api = recording();
    const w = start({
      fetch: api.doFetch,
      tools: [tool("t"), tool("meter", undefined, "metered_api")],
      lanes: { ...LANE_LIMITS, deterministic: 0 },
    });
    await until((js) => js.some((j) => messageOf(j) === "m" && j.status === "done"));
    await Bun.sleep(300);
    w.stop();
    await w.done;
    expect((await listJobs()).find((j) => messageOf(j) === "p")?.status).toBe("queued");
    const identified = api.of("identify")[0]?.body as {
      capabilities: string[];
      tools: { name: string }[];
    };
    expect(identified.capabilities).not.toContain("tool:t");
    expect(identified.capabilities).not.toContain("job:ping");
    expect(identified.tools.map((t) => t.name)).toEqual(["meter"]);
  });

  test("a step whose connectors list the local model first is taken by the local lane even when the remote lane polls", async () => {
    const local = "llm:ollama:m:latest";
    const remote = "llm:gemini:m";
    const answer = async () => ({ v: "x", u: "https://acme.test" });
    await enqueue(db, "step", {
      runId: crypto.randomUUID(),
      nodeId: "n1",
      call: {
        kind: "llm",
        connectors: [local, remote],
        system: "s",
        prompt: "p",
        outputSchema: { type: "object" },
        findingMap: [{ kind: "k", value: "/v", url: "/u" }],
      },
    });
    const api = recording();
    const w = start({
      fetch: api.doFetch,
      connectors: [llmFactory("gemini", ["m"], answer), llmFactory("ollama", ["m"], answer)],
    });
    const [job] = await until((js) => js.some((j) => j.status === "done"));
    await waitFor(() => api.claims().some((c) => c.want.includes(remote)));
    w.stop();
    await w.done;
    expect(job?.connector).toBe(local);
    const remoteClaim = api.claims().find((c) => c.want.includes(remote));
    expect(remoteClaim?.with).toContain(local);
  });

  test("a session lost while four lanes poll is replaced once", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    const api = recording();
    const lanes = ["job:ping", "llm:ollama:m:latest", "llm:gemini:m", "tool:meter"];
    const claimed = (c: string, from = 0) =>
      api
        .claims()
        .slice(from)
        .some((r) => r.want.includes(c));
    const w = start({
      fetch: api.doFetch,
      tools: [tool("meter", undefined, "metered_api")],
      connectors: [fakeFactory("ollama", ["m"]), fakeFactory("gemini", ["m"])],
    });
    await waitFor(() => lanes.every((c) => claimed(c)));
    const before = api.claims().length;
    await endSessions();
    await waitFor(async () => (await sessionRows()).length === 2);
    await waitFor(() => lanes.every((c) => claimed(c, before)));
    await Bun.sleep(1500);
    w.stop();
    await w.done;
    expect(await sessionRows()).toHaveLength(2);
  }, 10_000);

  test("a clean stop closes the session after the jobs of every lane finish", async () => {
    const held = heldTools({ a: "deterministic", b: "metered_api" });
    await enqueueStep("a");
    await enqueueStep("b");
    const w = start({ tools: held.tools });
    await waitFor(() => held.active("a") === 1 && held.active("b") === 1);
    w.stop();
    await Bun.sleep(200);
    expect(await sessionRows()).toMatchObject([{ endedAt: null }]);
    held.release();
    expect(await w.done).toBe("stopped");
    expect((await listJobs()).map((j) => j.status)).toEqual(["done", "done"]);
    expect((await sessionRows()).map((r) => r.endReason)).toEqual(["closed"]);
  });
});

describe("quota cooldowns", () => {
  const quota =
    (capability: string, opts?: ConstructorParameters<typeof QuotaExhausted>[1]) => async () => {
      throw new QuotaExhausted(capability, opts);
    };

  const naming = (capability: string) => (c: Claim) =>
    c.want.includes(capability) || c.with.includes(capability);

  const released = (js: JobRow[]) => js.some((j) => j.lastError?.startsWith("released:"));

  test("a tool that throws QuotaExhausted releases the job: status queued, attempts 0, one quota_exhausted issue", async () => {
    await enqueueStep("t");
    const w = start({ tools: [tool("t", quota("tool:t"))] });
    const [job] = await until(released);
    expect(await issuesFiled()).toMatchObject([
      { kind: "quota_exhausted", source: "worker", detail: { capability: "tool:t" } },
    ]);
    w.stop();
    await w.done;
    expect(job).toMatchObject({
      status: "queued",
      attempts: 0,
      lastError: "released: tool:t quota exhausted",
    });
  });

  test("the capability is left out of every claim while cooling", async () => {
    await enqueueStep("t");
    const api = recording();
    const w = start({
      fetch: api.doFetch,
      tools: [tool("t", quota("tool:t"))],
      lanes: { ...LANE_LIMITS, deterministic: 1 },
    });
    await until(released);
    await waitFor(() => {
      const last = api.claims().at(-1);
      return last !== undefined && !naming("tool:t")(last);
    });
    const last = api.claims().at(-1);
    w.stop();
    await w.done;
    expect(last?.want).toEqual(["job:ping"]);
  });

  test("a cooling prefix hides its models", async () => {
    const api = recording();
    const w = start({
      fetch: api.doFetch,
      connectors: [
        (ctx) => {
          ctx.cooldowns.start("llm:gemini");
          return fakeFactory("gemini", ["gemini-3.8-flash"])(ctx);
        },
        fakeFactory("ollama", ["qwen3"]),
      ],
    });
    await waitFor(() => api.claims().some(naming("llm:ollama:qwen3:latest")));
    w.stop();
    await w.done;
    expect(api.claims().some(naming("llm:gemini:gemini-3.8-flash"))).toBe(false);
  });

  test("after the cooldown ends the capability is offered again", async () => {
    await enqueueStep("m", { message: "first" });
    const api = recording();
    let calls = 0;
    const retryAfter = () => new Date(Date.now() + 700);
    const w = start({
      fetch: api.doFetch,
      tools: [
        tool(
          "m",
          async () => {
            if (calls++ === 0) throw new QuotaExhausted("tool:m", { retryAfter: retryAfter() });
            return NO_FINDINGS;
          },
          "metered_api",
        ),
      ],
      lanes: { ...LANE_LIMITS, metered_api: 1 },
    });
    await until(released);
    await Bun.sleep(300);
    const cooling = api.claims().filter((c) => c.want.includes("tool:m")).length;
    await Bun.sleep(700);
    await enqueueStep("m", { message: "second" });
    await until((js) => js.some((j) => j.status === "done"), 6000);
    w.stop();
    await w.done;
    expect(cooling).toBe(1);
    expect(calls).toBe(2);
  }, 10_000);

  test("a cooling capability is left out of every lane's claim and returns when the cooldown ends, while another lane keeps claiming", async () => {
    const api = recording();
    await enqueueStep("meter", { message: "m" });
    await enqueueStep("t", { message: "p" });
    const w = start({
      fetch: api.doFetch,
      tools: [tool("t"), tool("meter", undefined, "metered_api")],
      connectors: [
        (ctx) => {
          ctx.cooldowns.start("tool:meter", { forMs: 1500, quiet: true });
          return fakeFactory("ollama", [])(ctx);
        },
      ],
    });
    await until((js) => js.some((j) => messageOf(j) === "p" && j.status === "done"));
    await Bun.sleep(300);
    const queued = (await listJobs()).find((j) => messageOf(j) === "m")?.status;
    const earlyClaims = [...api.claims()];
    await until((js) => js.every((j) => j.status === "done"), 6000);
    w.stop();
    await w.done;
    expect(queued).toBe("queued");
    expect(earlyClaims.some(naming("tool:meter"))).toBe(false);
  });

  test("exactly one quota_exhausted report reaches the API for two jobs failing on the same capability", async () => {
    await enqueueStep("t", { message: "a" });
    await enqueueStep("t", { message: "b" });
    const w = start({
      tools: [tool("t", quota("tool:t"))],
      lanes: { ...LANE_LIMITS, deterministic: 2 },
    });
    await until((js) => js.filter((j) => j.lastError?.startsWith("released:")).length === 2);
    const filed = await issuesFiled();
    w.stop();
    await w.done;
    expect(filed).toMatchObject([{ kind: "quota_exhausted", source: "worker", count: 1 }]);
  });

  test("the release reason and the report carry the capability and never the provider's response body", async () => {
    const body = '{"error":{"message":"Quota exceeded for wly-secret-project"}}';
    await enqueueStep("t");
    const w = start({
      tools: [
        tool("t", async () => {
          throw Object.assign(new QuotaExhausted("llm:gemini", { rejectedKey: true }), {
            cause: new Error(body),
          });
        }),
      ],
      lanes: { ...LANE_LIMITS, deterministic: 1 },
    });
    const [job] = await until(released);
    const [issue] = await issuesFiled();
    w.stop();
    await w.done;
    expect(job?.lastError).toBe("released: llm:gemini key rejected");
    expect(issue?.lastMessage).toBe("worker w: llm:gemini key rejected");
    expect(issue?.detail).toMatchObject({ capability: "llm:gemini" });
    expect(JSON.stringify(issue)).not.toContain("wly-secret-project");
  });

  test("an unavailable capability releases its jobs without an attempt, leaves the capability out while cooling, and files one capability_unavailable issue", async () => {
    await enqueueStep("t", { message: "a" });
    await enqueueStep("t", { message: "b" });
    const api = recording();
    const w = start({
      fetch: api.doFetch,
      tools: [
        tool("t", async () => {
          throw new CapabilityUnavailable("tool:t", "downloading x answered 503");
        }),
      ],
      lanes: { ...LANE_LIMITS, deterministic: 2 },
    });
    await until((js) => js.some((j) => j.lastError?.startsWith("released:")));
    const filed = await issuesFiled();
    await Bun.sleep(300);
    const last = api.claims().at(-1);
    w.stop();
    await w.done;
    const after = await listJobs();
    expect(after.every((j) => j.status === "queued" && j.attempts === 0)).toBe(true);
    expect(after.map((j) => j.lastError)).toContain(
      "released: tool:t unavailable: downloading x answered 503",
    );
    expect(last && naming("tool:t")(last)).toBe(false);
    expect(filed).toMatchObject([{ kind: "capability_unavailable", source: "worker", count: 1 }]);
  });

  test("a release that loses its lease is dropped and the harness carries on", async () => {
    await enqueueStep("t", { message: "lost" });
    let calls = 0;
    const w = start({
      tools: [
        tool("t", async () => {
          if (calls++ > 0) return NO_FINDINGS;
          await db.execute(sql`UPDATE jobs SET lease_token = gen_random_uuid()`);
          throw new QuotaExhausted("tool:t");
        }),
      ],
      lanes: { ...LANE_LIMITS, deterministic: 1 },
    });
    await until((js) => js.length === 1 && calls === 1);
    await Bun.sleep(100);
    await enqueue(db, "ping", { message: "next" });
    const after = await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    expect(await w.done).toBe("stopped");
    expect(after.map((j) => j.status).sort()).toEqual(["done", "leased"]);
    expect(after.find((j) => j.status === "leased")?.lastError).toBeNull();
  });
});

describe("tool steps", () => {
  const strictTool = (run: Tool["run"] = async () => NO_FINDINGS): Tool => ({
    declaration: {
      ...declaration("strict"),
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" } },
        required: ["domain"],
      },
    },
    run,
  });

  test("an input the declaration refuses fails the step for good without running the tool", async () => {
    await enqueueStep("strict", { domain: 3 });
    let ran = false;
    const w = start({
      tools: [
        strictTool(async () => {
          ran = true;
          return NO_FINDINGS;
        }),
      ],
    });
    const [job] = await until((js) => js.some((j) => j.status === "failed"));
    w.stop();
    await w.done;
    expect(ran).toBe(false);
    expect(job?.lastError).toContain("domain");
  });

  test("an input schema zod cannot compile fails the step for good", async () => {
    await enqueueStep("odd");
    const odd: Tool = {
      declaration: { ...declaration("odd"), inputSchema: { if: { type: "string" } } },
      run: async () => NO_FINDINGS,
    };
    const w = start({ tools: [odd] });
    const [job] = await until((js) => js.some((j) => j.status === "failed"));
    w.stop();
    await w.done;
    expect(job?.lastError).toContain("cannot be compiled");
  });

  test("a result with a finding that has no URL fails the attempt with its path and completes nothing", async () => {
    await enqueueStep("t");
    const bad = {
      findings: [{ kind: "k", value: 1, source: {}, seenAt: new Date().toISOString() }],
    };
    const w = start({ tools: [tool("t", async () => bad as unknown as StepResult)] });
    const [job] = await until((js) => js.some((j) => j.lastError !== null));
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "queued", attempts: 1, result: null });
    expect(job?.lastError).toContain("findings/0/source/url");
  });
});

describe("llm steps", () => {
  const ANSWER = {
    summary: "Acme makes anvils",
    summaryUrl: "https://acme.test/about",
    leaders: [
      { name: "Ada", page: "https://acme.test/ada", said: "I founded Acme" },
      { name: "Bo", page: "https://acme.test/bo" },
    ],
  };

  const enqueueLlm = (over: Record<string, unknown> = {}) =>
    enqueue(db, "step", {
      runId: crypto.randomUUID(),
      nodeId: "n1",
      call: {
        kind: "llm",
        connectors: ["llm:ollama:m:latest"],
        system: "sys",
        prompt: "p",
        outputSchema: { type: "object" },
        findingMap: [{ kind: "company.summary", value: "/summary", url: "/summaryUrl" }],
        ...over,
      },
    });

  const answering = (answer: unknown) => async () => answer;
  const ollama = (generate: Connector["generateJson"]) => llmFactory("ollama", ["m"], generate);
  const finished = (js: JobRow[]) => js.some((j) => j.status === "done" || j.lastError !== null);

  test("the connector the lease chose is the one called, with the model, prompts, schema, temperature 0", async () => {
    const calls: { connector: string; req: JsonRequest }[] = [];
    const record = (connector: string) => async (req: JsonRequest) => {
      calls.push({ connector, req });
      return ANSWER;
    };
    await enqueueLlm({ connectors: ["llm:ollama:m:latest", "llm:gemini:g"] });
    const w = start({
      connectors: [llmFactory("gemini", ["g"], record("gemini")), ollama(record("ollama"))],
    });
    const [job] = await until(finished);
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "done", connector: "llm:ollama:m:latest" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      connector: "ollama",
      req: {
        model: "m",
        system: "sys",
        prompt: "p",
        jsonSchema: { type: "object" },
        temperature: 0,
      },
    });
  });

  test("each and quote map the answer into stored findings", async () => {
    await enqueueLlm({
      findingMap: [
        { kind: "company.leader", each: "/leaders", value: "/name", url: "/page", quote: "/said" },
      ],
    });
    const w = start({ connectors: [ollama(answering(ANSWER))] });
    const before = Date.now();
    const [job] = await until(finished);
    w.stop();
    await w.done;
    const { findings } = (job?.result ?? {}) as { findings: Finding[] };
    expect(findings.map(({ seenAt: _, ...f }) => f)).toEqual([
      {
        kind: "company.leader",
        value: "Ada",
        source: { url: "https://acme.test/ada", quote: "I founded Acme" },
      },
      { kind: "company.leader", value: "Bo", source: { url: "https://acme.test/bo" } },
    ]);
    expect(Date.parse(findings[0]?.seenAt ?? "")).toBeGreaterThanOrEqual(before - 1000);
  });

  test("an answer that does not match the output schema fails the attempt with the reason and completes nothing", async () => {
    await enqueueLlm({
      outputSchema: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    });
    const w = start({ connectors: [ollama(answering({ summary: 7 }))] });
    const [job] = await until(finished);
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "queued", attempts: 1, result: null });
    expect(job?.lastError).toStartWith("model output does not match the output schema: summary");
  });

  test("an output schema zod cannot compile fails the step for good before the model is called", async () => {
    await enqueueLlm({ outputSchema: { if: { type: "string" } } });
    let called = false;
    const w = start({
      connectors: [
        ollama(async () => {
          called = true;
          return ANSWER;
        }),
      ],
    });
    const [job] = await until(finished);
    w.stop();
    await w.done;
    expect(called).toBe(false);
    expect(job?.status).toBe("failed");
    expect(job?.lastError).toContain("output schema cannot be compiled");
  });

  test("a connector's QuotaExhausted releases the job without an attempt and cools the capability", async () => {
    await enqueueLlm();
    const w = start({
      connectors: [
        ollama(async () => {
          throw new QuotaExhausted("llm:ollama:m:latest");
        }),
      ],
    });
    const [job] = await until((js) => js.some((j) => j.lastError?.startsWith("released:")));
    expect(await issuesFiled()).toMatchObject([
      { kind: "quota_exhausted", detail: { capability: "llm:ollama:m:latest" } },
    ]);
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "queued", attempts: 0 });
  });

  for (const [what, error] of [
    ["throws", new Error("provider answered 500")],
    ["answers non-JSON", new LlmOutputError("model output is not JSON: hello")],
  ] as const) {
    test(`a connector that ${what} fails the attempt with its message, and the next job still runs`, async () => {
      await enqueueLlm();
      await enqueueLlm();
      let calls = 0;
      const w = start({
        connectors: [
          ollama(async () => {
            calls++;
            if (calls === 1) throw error;
            return ANSWER;
          }),
        ],
      });
      const js = await until(
        (rows) => rows.some((j) => j.status === "done") && rows.some((j) => j.lastError !== null),
      );
      w.stop();
      await w.done;
      expect(js.find((j) => j.lastError !== null)).toMatchObject({
        status: "queued",
        attempts: 1,
        lastError: error.message,
      });
    });
  }

  test("a failed job's log names its connector, the error's kind and how long it was held, never the error's text", async () => {
    await enqueueLlm();
    const lines: string[] = [];
    const logger = createLogger({
      service: "willy-worker",
      level: "debug",
      write: (l) => lines.push(l),
    });
    const w = start({
      logger,
      connectors: [
        ollama(async () => {
          throw new LlmOutputError("model output is not JSON: Ada Lovelace founded Acme");
        }),
      ],
    });
    await until((rows) => rows.some((j) => j.lastError !== null));
    w.stop();
    await w.done;
    const failed = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((r) => r.msg === "job failed");
    expect(failed).toMatchObject({ connector: "llm:ollama:m:latest", errorName: "LlmOutputError" });
    expect(typeof failed?.heldMs).toBe("number");
    expect(lines.join("\n")).not.toContain("Ada Lovelace");
  });

  describe("fromPrompt", () => {
    const PROMPT =
      "Acme page: https://acme.test/ada says: I  founded\nAcme. Also https://acme.test/bo";
    const leaders = {
      kind: "company.leader",
      each: "/leaders",
      value: "/name",
      url: "/page",
      quote: "/said",
    };
    const run = async (
      findingMap: unknown[],
      answer: unknown,
      over: Record<string, unknown> = {},
    ) => {
      await enqueueLlm({ prompt: PROMPT, findingMap, ...over });
      const w = start({ connectors: [ollama(answering(answer))] });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      return job;
    };
    const found = (job: JobRow | undefined) =>
      ((job?.result ?? { findings: [] }) as { findings: Finding[] }).findings;
    const urls = (job: JobRow | undefined) => found(job).map((f) => f.source.url);
    const values = (job: JobRow | undefined) => found(job).map((f) => f.value);

    test("an item whose quote is not in the prompt is dropped and the rest land", async () => {
      const job = await run([{ ...leaders, fromPrompt: true }], {
        leaders: [
          { name: "Ada", page: "https://acme.test/ada", said: "i founded ACME." },
          { name: "Bo", page: "https://acme.test/bo", said: "I invented the anvil" },
          { name: "Cy", page: "https://acme.test/bo" },
        ],
      });
      expect(job?.status).toBe("done");
      expect(urls(job)).toEqual(["https://acme.test/ada", "https://acme.test/bo"]);
      expect(values(job)).toEqual(["Ada", "Cy"]);
    });

    test("an item whose url is not in the prompt is dropped", async () => {
      const job = await run([{ ...leaders, fromPrompt: true }], {
        leaders: [
          { name: "Ada", page: "https://acme.test/ada", said: "I founded Acme." },
          { name: "Dee", page: "https://elsewhere.test/dee", said: "I founded Acme." },
        ],
      });
      expect(urls(job)).toEqual(["https://acme.test/ada"]);
    });

    test("a url that is only the start of one in the prompt is dropped", async () => {
      const job = await run([{ ...leaders, fromPrompt: true }], {
        leaders: [
          { name: "Ada", page: "https://acme.test/ada", said: "I founded Acme." },
          { name: "Home", page: "https://acme.test", said: "I founded Acme." },
          { name: "Short", page: "https://acme.test/a", said: "I founded Acme." },
        ],
      });
      expect(urls(job)).toEqual(["https://acme.test/ada"]);
    });

    test("a url followed by punctuation in the prompt still holds", async () => {
      const job = await run(
        [{ ...leaders, fromPrompt: true }],
        { leaders: [{ name: "Ada", page: "https://acme.test/ada", said: "I founded Acme." }] },
        { prompt: "See (https://acme.test/ada), where I founded Acme." },
      );
      expect(urls(job)).toEqual(["https://acme.test/ada"]);
    });

    describe("urls in the prompt", () => {
      const cited = async (promptText: string, page: string) => {
        const job = await run(
          [{ ...leaders, fromPrompt: true }],
          { leaders: [{ name: "Ada", page, said: "I founded Acme." }] },
          { prompt: `${promptText} I founded Acme.` },
        );
        return urls(job);
      };
      const WIKI = "https://en.wikipedia.org/wiki/Acme_(company)";

      const URL = "https://acme.test/ada";
      const holding: [string, string, string][] = [
        ["parentheses given whole", `See ${WIKI} .`, WIKI],
        ["parentheses before a full stop", `See ${WIKI}.`, WIKI],
        [
          "an apostrophe in its path",
          "Read https://acme.test/books/o'reilly now",
          "https://acme.test/books/o'reilly",
        ],
        ["bold", `**${URL}**`, URL],
        ["a table cell", `| ${URL} |`, URL],
        ["parentheses around it", `(${URL})`, URL],
        ["parentheses around a url with parentheses", `(see ${WIKI})`, WIKI],
        ["a markdown link", `[Ada](${URL})`, URL],
        ["a markdown link to a url with parentheses", `[Acme](${WIKI})`, WIKI],
      ];
      for (const [name, text, url] of holding) {
        test(`a url in ${name} holds`, async () => {
          expect(await cited(text, url)).toEqual([url]);
        });
      }

      test("a url that is only a prefix of a longer one in the prompt is dropped", async () => {
        expect(await cited("See https://acme.test/ada/team", "https://acme.test/ada")).toEqual([]);
      });
    });

    test("a quote matches across typographic apostrophes, quotes and dashes", async () => {
      const job = await run(
        [{ ...leaders, fromPrompt: true }],
        {
          leaders: [
            { name: "Ada", page: "https://acme.test/ada", said: `We're "hiring" - join us` },
          ],
        },
        { prompt: "https://acme.test/ada says: We\u2019re \u201Chiring\u201D \u2014 join us" },
      );
      expect(urls(job)).toEqual(["https://acme.test/ada"]);
    });

    test("a single-item entry whose url is not in the prompt yields nothing and the other entries land", async () => {
      const job = await run(
        [
          { kind: "company.summary", value: "/summary", url: "/summaryUrl", fromPrompt: true },
          { kind: "company.other", value: "/summary", url: "/summaryUrl" },
        ],
        { summary: "x", summaryUrl: "https://nowhere.test/" },
      );
      expect(found(job).map((f) => f.kind)).toEqual(["company.other"]);
    });

    test("without fromPrompt nothing is dropped", async () => {
      const job = await run([leaders], {
        leaders: [{ name: "Dee", page: "https://elsewhere.test/dee", said: "not in the prompt" }],
      });
      expect(urls(job)).toEqual(["https://elsewhere.test/dee"]);
    });

    const brief = {
      kind: "company.brief",
      value: "",
      url: "/sources/0/url",
      fromPrompt: true,
      cites: "/sources",
    };

    test("with cites, a cited entry whose url is not in the prompt is removed with its links, and the item lands", async () => {
      const job = await run([brief], {
        text: "Ada founded [Acme](https://acme.test/ada). It sells [anvils](https://invented.test/x).",
        sources: [{ url: "https://invented.test/x" }, { url: "https://acme.test/ada" }],
      });
      expect(job?.status).toBe("done");
      expect(values(job)).toEqual([
        {
          text: "Ada founded [Acme](https://acme.test/ada). It sells anvils.",
          sources: [{ url: "https://acme.test/ada" }],
        },
      ]);
      expect(urls(job)).toEqual(["https://acme.test/ada"]);
    });

    test("with cites, an item none of whose cited urls is in the prompt fails the attempt", async () => {
      const job = await run([brief], {
        text: "Made up.",
        sources: [{ url: "https://invented.test/x" }],
      });
      expect(job).toMatchObject({ status: "queued", attempts: 1 });
      expect(job?.lastError).toContain("none of the cited urls");
    });

    test("with searched, the value records that the call did not search", async () => {
      const job = await run([{ ...brief, searched: true }], {
        text: "Ada.",
        sources: [{ url: "https://acme.test/ada" }],
      });
      expect(values(job)).toEqual([
        { text: "Ada.", sources: [{ url: "https://acme.test/ada" }], searched: false },
      ]);
    });

    test("with searched, the value of a :search call records that it searched", async () => {
      await enqueueLlm({
        connectors: ["llm:ollama:m:latest:search"],
        prompt: "Research Acme.",
        findingMap: [{ ...brief, searched: true }],
      });
      const w = start({
        connectors: [
          llmFactory(
            "ollama",
            ["m"],
            answering({ text: "Anvils.", sources: [{ url: "https://found.test/a" }] }),
            async () => ({
              text: "Acme makes anvils.",
              sources: [{ url: "https://found.test/a" }],
            }),
          ),
        ],
      });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      expect(values(job)).toEqual([
        { text: "Anvils.", sources: [{ url: "https://found.test/a" }], searched: true },
      ]);
    });

    test("on a :search call the given text is the search's text and its sources, and the prompt", async () => {
      await enqueueLlm({
        connectors: ["llm:ollama:m:latest:search"],
        prompt: "Find leaders. https://prompt-only.test/x",
        findingMap: [{ ...leaders, fromPrompt: true }],
      });
      const w = start({
        connectors: [
          llmFactory(
            "ollama",
            ["m"],
            answering({
              leaders: [
                { name: "Ada", page: "https://found.test/ada/", said: "Ada founded it" },
                { name: "Bo", page: "https://prompt-only.test/x", said: "Ada founded it" },
                { name: "Cy", page: "https://found.test/ada", said: "Cy founded it" },
              ],
            }),
            async () => ({
              text: "Ada founded it.",
              sources: [{ url: "https://found.test/ada", title: "Ada" }],
            }),
          ),
        ],
      });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      expect(job?.status).toBe("done");
      expect(values(job)).toEqual(["Ada", "Bo"]);
    });
  });

  describe("search connectors", () => {
    const SEARCHED = {
      text: "Acme makes anvils.",
      sources: [
        { url: "https://acme.test/about", title: "About Acme", quote: "We make anvils" },
        { url: "https://acme.test/ada" },
      ],
    };
    const searcher = (
      generate: Connector["generateJson"],
      search: NonNullable<Connector["search"]> = async () => SEARCHED,
    ) => llmFactory("ollama", ["m"], generate, search);
    const searchCall = { connectors: ["llm:ollama:m:latest:search"] };

    test("a job listing only a :search connector searches, answers over the numbered sources and completes with findings", async () => {
      await enqueueLlm(searchCall);
      const asked: JsonRequest[] = [];
      const searches: { system: string; prompt: string }[] = [];
      const w = start({
        connectors: [
          searcher(
            async (req) => {
              asked.push(req);
              return ANSWER;
            },
            async (req) => {
              searches.push(req);
              return SEARCHED;
            },
          ),
        ],
      });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      expect(job).toMatchObject({ status: "done", connector: "llm:ollama:m:latest:search" });
      expect(searches).toMatchObject([{ system: "sys", prompt: "p" }]);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ system: "sys", jsonSchema: { type: "object" } });
      expect(asked[0]?.prompt).toContain("Acme makes anvils.");
      expect(asked[0]?.prompt).toContain("[1] https://acme.test/about");
      expect(asked[0]?.prompt).toContain("About Acme");
      expect(asked[0]?.prompt).toContain("We make anvils");
      expect(asked[0]?.prompt).toContain("[2] https://acme.test/ada");
      const { findings } = (job?.result ?? {}) as { findings: Finding[] };
      expect(findings.map((f) => f.source.url)).toEqual(["https://acme.test/about"]);
    });

    test("a search that returns no source fails the attempt without asking for the answer", async () => {
      await enqueueLlm(searchCall);
      let asked = false;
      const w = start({
        connectors: [
          searcher(
            async () => {
              asked = true;
              return ANSWER;
            },
            async () => ({ text: "nothing", sources: [] }),
          ),
        ],
      });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      expect(asked).toBe(false);
      expect(job).toMatchObject({ status: "queued", attempts: 1 });
      expect(job?.lastError).toContain("no source");
    });

    test("a finding whose url is not one of the search's sources fails the attempt", async () => {
      await enqueueLlm({
        ...searchCall,
        findingMap: [{ kind: "company.summary", value: "/summary", url: "/summaryUrl" }],
      });
      const w = start({
        connectors: [searcher(answering({ ...ANSWER, summaryUrl: "https://elsewhere.test/x" }))],
      });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      expect(job).toMatchObject({ status: "queued", attempts: 1, result: null });
      expect(job?.lastError).toContain("https://elsewhere.test/x");
    });

    test("a source url matches without its fragment, trailing slash or host case", async () => {
      await enqueueLlm({
        ...searchCall,
        findingMap: [{ kind: "company.summary", value: "/summary", url: "/summaryUrl" }],
      });
      const w = start({
        connectors: [
          searcher(answering({ ...ANSWER, summaryUrl: "https://ACME.test/about/#team" })),
        ],
      });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      expect(job?.status).toBe("done");
    });

    test("a source url matches across http and https and a leading www.", async () => {
      await enqueueLlm({
        ...searchCall,
        findingMap: [{ kind: "company.summary", value: "/summary", url: "/summaryUrl" }],
      });
      const w = start({
        connectors: [
          searcher(
            answering({ ...ANSWER, summaryUrl: "http://www.acme.test/about" }),
            async () => ({ text: "Acme.", sources: [{ url: "https://acme.test/about/" }] }),
          ),
        ],
      });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      expect(job?.status).toBe("done");
    });

    test("a plain call to the same model does not search", async () => {
      await enqueueLlm();
      let searched = false;
      const w = start({
        connectors: [
          searcher(answering(ANSWER), async () => {
            searched = true;
            return SEARCHED;
          }),
        ],
      });
      const [job] = await until(finished);
      w.stop();
      await w.done;
      expect(job?.status).toBe("done");
      expect(searched).toBe(false);
    });
  });

  test("a second model job waits while one runs under the default local_llm limit", async () => {
    await enqueueLlm({ prompt: "one" });
    await enqueueLlm({ prompt: "two" });
    const open = gate();
    const prompts: string[] = [];
    const w = start({
      connectors: [
        ollama(async (req) => {
          prompts.push(req.prompt);
          await open.opened;
          return ANSWER;
        }),
      ],
    });
    gates.push(open.open);
    await waitFor(() => prompts.length === 1);
    await Bun.sleep(300);
    expect(prompts).toHaveLength(1);
    open.open();
    await until((js) => js.length === 2 && js.every((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(prompts.toSorted()).toEqual(["one", "two"]);
  });

  describe("finding map", () => {
    const answer = {
      a: { "x/y": "https://t.test/1", "m~n": "https://t.test/2" },
      items: [
        { v: 1, u: "https://t.test/i0", q: "quoted" },
        { v: 2, u: "https://t.test/i1" },
      ],
      empty: [],
      notArray: 5,
      v: "root",
      u: "https://t.test/root",
    };
    type Row = {
      name: string;
      map: Record<string, unknown>;
      error?: string;
      findings?: { value: unknown; source: { url: string; quote?: string } }[];
    };
    const rows: Row[] = [
      {
        name: "root pointers",
        map: { value: "/v", url: "/u" },
        findings: [{ value: "root", source: { url: "https://t.test/root" } }],
      },
      {
        name: "escaped pointers",
        map: { value: "/v", url: "/a/x~1y" },
        findings: [{ value: "root", source: { url: "https://t.test/1" } }],
      },
      {
        name: "tilde pointers",
        map: { value: "/v", url: "/a/m~0n" },
        findings: [{ value: "root", source: { url: "https://t.test/2" } }],
      },
      {
        name: "each with array index in the value",
        map: { each: "/items", value: "/v", url: "/u", quote: "/q" },
        findings: [
          { value: 1, source: { url: "https://t.test/i0", quote: "quoted" } },
          { value: 2, source: { url: "https://t.test/i1" } },
        ],
      },
      { name: "empty each", map: { each: "/empty", value: "/v", url: "/u" }, findings: [] },
      {
        name: "each that does not resolve",
        map: { each: "/missing", value: "/v", url: "/u" },
        error: "each /missing",
      },
      {
        name: "each that is not an array",
        map: { each: "/notArray", value: "/v", url: "/u" },
        error: "each /notArray",
      },
      { name: "unresolved value", map: { value: "/nope", url: "/u" }, error: "value /nope" },
      { name: "unresolved url", map: { value: "/v", url: "/nope" }, error: "url /nope" },
      {
        name: "unresolved quote is left out",
        map: { value: "/v", url: "/u", quote: "/nope" },
        findings: [{ value: "root", source: { url: "https://t.test/root" } }],
      },
      {
        name: "url that is not a URL",
        map: { value: "/v", url: "/v" },
        error: "findings/0/source/url",
      },
    ];

    test("each rule resolves or fails as specified", async () => {
      for (const [i, row] of rows.entries()) {
        await enqueueLlm({ prompt: `row${i}`, findingMap: [{ kind: "k", ...row.map }] });
      }
      const w = start({
        connectors: [ollama(answering(answer))],
        lanes: { ...LANE_LIMITS, local_llm: 4 },
      });
      const all = await until(
        (js) => js.length === rows.length && js.every((j) => j.status === "done" || j.lastError),
      );
      w.stop();
      await w.done;
      for (const [i, row] of rows.entries()) {
        const job = all.find(
          (j) => (j.payload as { call: { prompt: string } }).call.prompt === `row${i}`,
        );
        if (row.error) {
          expect(job?.lastError, row.name).toContain(row.error);
          expect(job?.status, row.name).not.toBe("done");
        } else {
          const { findings } = (job?.result ?? {}) as {
            findings: { value: unknown; source: unknown }[];
          };
          expect(
            findings.map((f) => ({ value: f.value, source: f.source })),
            row.name,
          ).toEqual(row.findings ?? []);
        }
      }
    });
  });
});

describe("model rediscovery", () => {
  const SUMMARY = { summary: "Acme makes anvils", summaryUrl: "https://acme.test/about" };

  const enqueueModel = (capability: string) =>
    enqueue(db, "step", {
      runId: crypto.randomUUID(),
      nodeId: "n1",
      call: {
        kind: "llm",
        connectors: [capability],
        system: "sys",
        prompt: "p",
        outputSchema: { type: "object" },
        findingMap: [{ kind: "company.summary", value: "/summary", url: "/summaryUrl" }],
      },
    });

  /** An ollama connector listing what `models.list` holds at each discovery, or failing while `models.down`. */
  const listing = (models: { list: string[]; down?: boolean }) => () => ({
    name: "ollama",
    listModels: async () => {
      if (models.down) throw new Error("connection refused");
      return models.list;
    },
    generateJson: async () => SUMMARY,
  });

  const statusOf = async (id: string) => (await listJobs()).find((j) => j.id === id)?.status;

  type On = Parameters<typeof intercept>[0];

  /** A fetch whose claims wait at most one second, so a drain does not wait out a long-poll; `on` answers other calls. */
  const shortPolls = (on: On = () => undefined) =>
    intercept((call, input, init) => {
      if (call !== "claim") return on(call, input, init);
      const body = { ...JSON.parse(String(init?.body)), waitSeconds: 1 };
      return fetch(input, { ...init, body: JSON.stringify(body) });
    });

  const watch = (over: Partial<HarnessOptions> = {}, on?: On) =>
    start({ fetch: shortPolls(on), ...over });

  test("a model pulled after start is offered within one interval and its job completes", async () => {
    const models = { list: [] as string[] };
    watch({ connectors: [listing(models)], rediscoverMs: 100 });
    const job = await enqueueModel("llm:ollama:m:latest");
    await Bun.sleep(300);
    expect(await statusOf(job.id)).toBe("queued");
    models.list = ["m"];
    await until((js) => js.some((j) => j.id === job.id && j.status === "done"), 2000);
    const rows = await sessionRows();
    expect(rows.map((r) => r.endReason)).toEqual(["closed", null]);
    expect(rows[1]?.capabilities).toContain("llm:ollama:m:latest");
  });

  test("a job running when the models change completes on its own session before the new session opens", async () => {
    const models = { list: [] as string[] };
    const started = gate();
    const release = gate();
    gates.push(release.open);
    const w = watch({
      connectors: [listing(models)],
      rediscoverMs: 100,
      tools: [
        tool("t", async () => {
          started.open();
          await release.opened;
          return NO_FINDINGS;
        }),
      ],
    });
    const job = await enqueueStep("t");
    await started.opened;
    models.list = ["m"];
    await Bun.sleep(400);
    expect((await sessionRows()).length).toBe(1);
    release.open();
    await until((js) => js.some((j) => j.id === job.id && j.status === "done"));
    await waitFor(async () => (await sessionRows()).length === 2);
    const rows = await sessionRows();
    expect(rows[0]?.endReason).toBe("closed");
    expect(rows[1]?.capabilities).toContain("llm:ollama:m:latest");
    w.stop();
    expect(await w.done).toBe("stopped");
  });

  test("a model that disappears is no longer claimed while the others keep working", async () => {
    const models = { list: ["m", "n"] };
    watch({ connectors: [listing(models)], rediscoverMs: 100 });
    await waitFor(async () => (await sessionRows()).length === 1);
    models.list = ["n"];
    await waitFor(async () => (await sessionRows()).length === 2);
    const gone = await enqueueModel("llm:ollama:m:latest");
    const kept = await enqueueModel("llm:ollama:n:latest");
    await until((js) => js.some((j) => j.id === kept.id && j.status === "done"));
    await Bun.sleep(300);
    expect(await statusOf(gone.id)).toBe("queued");
  });

  test("an unchanged set and a provider unreachable for one discovery open no new session", async () => {
    const models = { list: ["m"], down: false };
    const rec = recording();
    watch({ connectors: [listing(models)], rediscoverMs: 50, fetch: rec.doFetch });
    await Bun.sleep(300);
    models.down = true;
    await Bun.sleep(150);
    models.down = false;
    await Bun.sleep(300);
    expect(rec.of("identify").length).toBe(1);
    expect((await sessionRows()).length).toBe(1);
    const job = await enqueueModel("llm:ollama:m:latest");
    await until((js) => js.some((j) => j.id === job.id && j.status === "done"));
  });

  test("a stop while draining still ends as stopped", async () => {
    const models = { list: [] as string[] };
    const started = gate();
    const w = watch({
      connectors: [listing(models)],
      rediscoverMs: 50,
      stopGraceMs: 100,
      tools: [
        tool(
          "t",
          untilAborted(
            () => {},
            async () => started.open(),
          ),
        ),
      ],
    });
    await enqueueStep("t");
    await started.opened;
    models.list = ["m"];
    await Bun.sleep(1300);
    const waiting = await enqueueStep("t");
    await Bun.sleep(300);
    expect(await statusOf(waiting.id)).toBe("queued");
    w.stop();
    expect(await w.done).toBe("stopped");
    expect((await sessionRows()).map((r) => r.endReason)).toEqual(["closed"]);
  });

  test("a provider unreachable for three listings in a row keeps its models, then they leave until it answers again", async () => {
    const models = { list: ["m"], down: false };
    let downListings = 0;
    const connector = () => ({
      name: "ollama",
      listModels: async () => {
        if (!models.down) return models.list;
        downListings++;
        throw new Error("connection refused");
      },
      generateJson: async () => SUMMARY,
    });
    watch({ connectors: [connector], rediscoverMs: 100 });
    await waitFor(async () => (await sessionRows()).length === 1);
    models.down = true;
    await waitFor(() => downListings === 3);
    expect((await sessionRows()).length).toBe(1);
    await waitFor(async () => (await sessionRows()).length === 2);
    expect((await sessionRows())[1]?.capabilities).not.toContain("llm:ollama:m:latest");
    models.down = false;
    await waitFor(async () => (await sessionRows()).length === 3);
    expect((await sessionRows())[2]?.capabilities).toContain("llm:ollama:m:latest");
  });

  test("a rediscovery that throws leaves the session working on its models", async () => {
    let listings = 0;
    const connector = () => ({
      name: "ollama",
      listModels: async () => (++listings === 1 ? ["m"] : (null as unknown as string[])),
      generateJson: async () => SUMMARY,
    });
    const warnings: unknown[] = [];
    const w = watch({
      connectors: [connector],
      rediscoverMs: 50,
      logger: { ...silentLogger, warn: (fields: unknown) => void warnings.push(fields) },
    });
    await waitFor(() => listings >= 3);
    const job = await enqueueModel("llm:ollama:m:latest");
    await until((js) => js.some((j) => j.id === job.id && j.status === "done"));
    expect(await Promise.race([w.done, Bun.sleep(100).then(() => "running")])).toBe("running");
    expect((await sessionRows()).map((r) => r.endReason)).toEqual([null]);
    expect(warnings[0]).toMatchObject({ providers: ["ollama"] });
  });

  test("a throw out of a running session closes that session", async () => {
    const logger = {
      ...silentLogger,
      info: (_fields: unknown, msg?: string) => {
        if (msg === "worker started") throw new Error("log sink broke");
      },
    };
    const w = watch({ logger });
    running = running.filter((r) => r !== w);
    await expect(w.done).rejects.toThrow("log sink broke");
    expect((await sessionRows()).map((r) => r.endReason)).toEqual(["closed"]);
  });

  test("a renew whose identify never answers does not hold the drain's close", async () => {
    const models = { list: [] as string[] };
    const started = gate();
    const release = gate();
    gates.push(release.open);
    let goneOnce = true;
    let identifies = 0;
    watch(
      {
        connectors: [listing(models)],
        rediscoverMs: 100,
        identifyTimeoutMs: 200,
        tools: [
          tool("t", async () => {
            started.open();
            await release.opened;
            return NO_FINDINGS;
          }),
        ],
      },
      (call, _input, init) => {
        if (call === "complete" && goneOnce) {
          goneOnce = false;
          return Promise.resolve(Response.json({ error: "unknown_session" }, { status: 410 }));
        }
        if (call === "identify" && ++identifies === 2) return hang(init);
        return undefined;
      },
    );
    await enqueueStep("t");
    await started.opened;
    models.list = ["m"];
    await Bun.sleep(300);
    release.open();
    await waitFor(async () => (await sessionRows()).length === 2, 3000);
    const rows = await sessionRows();
    expect(rows[0]?.capabilities).not.toContain("llm:ollama:m:latest");
    expect(rows[1]?.capabilities).toContain("llm:ollama:m:latest");
  });

  test("a session renewed while the drain closes its session is closed as well", async () => {
    const models = { list: [] as string[] };
    const started = gate();
    const release = gate();
    gates.push(release.open);
    let goneOnce = true;
    let identifies = 0;
    const w = watch(
      {
        connectors: [listing(models)],
        rediscoverMs: 100,
        tools: [
          tool("t", async () => {
            started.open();
            await release.opened;
            return NO_FINDINGS;
          }),
        ],
      },
      (call, input, init) => {
        if (call === "complete" && goneOnce) {
          goneOnce = false;
          return Promise.resolve(Response.json({ error: "unknown_session" }, { status: 410 }));
        }
        if (call === "identify" && ++identifies === 2) {
          return Bun.sleep(300).then(() => fetch(input, init));
        }
        return undefined;
      },
    );
    await enqueueStep("t");
    await started.opened;
    models.list = ["m"];
    await Bun.sleep(300);
    release.open();
    await waitFor(async () => (await sessionRows()).length === 3);
    await Bun.sleep(300);
    const rows = await sessionRows();
    expect(rows.filter((r) => r.endReason === "closed")).toHaveLength(1);
    expect(
      rows.filter((r) => r.endReason === null && !r.capabilities.includes("llm:ollama:m:latest")),
    ).toHaveLength(1);
    w.stop();
    expect(await w.done).toBe("stopped");
  });
});
