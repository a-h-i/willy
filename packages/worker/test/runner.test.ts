import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { LlmRequest, WorkerReport } from "@willy/shared";
import { createLogger, silentLogger } from "@willy/shared/log";
import { asc, desc, eq, sql } from "drizzle-orm";
import { issues, jobs, workerSessions } from "../../api/src/db/schema";
import { issueRecorder } from "../../api/src/issues/record";
import { claimLeases, enqueue } from "../../api/src/jobs/queue";
import { serveOptions } from "../../api/src/serve";
import { createWorkerToken } from "../../api/src/workers/tokens";
import { testApp, testDb } from "../../api/test/helpers";
import type { WorkerConfig } from "../src/config";
import { type Cooldowns, createCooldowns } from "../src/cooldowns";
import { basePromptsFor } from "../src/handlers/qualify-fit";
import { LANE_DEFAULTS } from "../src/lanes";
import { CapabilityUnavailable, QuotaExhausted } from "../src/quota";
import { cooldownReport } from "../src/report";
import { FinalFailure, RetryLater } from "../src/retry";
import { runWorker } from "../src/runner";
import { type Searcher, webSearch } from "../src/search/web";

type Db = Awaited<ReturnType<typeof testApp>>["db"];
type JobRow = {
  id: string;
  type: string;
  status: string;
  attempts: number;
  lastError: string | null;
  result: unknown;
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

let db: Db;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let workerId: string;
let token: string;
let running: { stop: () => void; done: Promise<unknown> }[] = [];
/** Gates of held handlers, opened in teardown so a failed test never leaves a job waiting. */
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

const config = (over: Partial<WorkerConfig> = {}): WorkerConfig => ({
  apiUrl: baseUrl,
  token,
  capabilities: [],
  lanes: LANE_DEFAULTS,
  logLevel: "info",
  logPretty: false,
  deepseek: null,
  tavily: null,
  gemini: null,
  anthropic: null,
  openai: null,
  embed: false,
  cacheDir: "/tmp/willy-test-cache",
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

/** A fetch that records each call and its JSON body. */
function recording() {
  const calls: { call: Call | undefined; body: unknown }[] = [];
  const doFetch = intercept((call, _input, init) => {
    calls.push({ call, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return undefined;
  });
  const of = (call: Call) => calls.filter((c) => c.call === call);
  return { calls, of, doFetch };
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
    })
    .from(jobs)
    .orderBy(desc(jobs.updatedAt));

const sessionRows = () =>
  db
    .select()
    .from(workerSessions)
    .where(eq(workerSessions.workerId, workerId))
    .orderBy(asc(workerSessions.createdAt));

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

function start(over: Partial<WorkerConfig> = {}, opts: Parameters<typeof runWorker>[1] = {}) {
  const ctl = new AbortController();
  const done = runWorker(config(over), { logger: silentLogger, signal: ctl.signal, ...opts });
  const w = { stop: () => ctl.abort(), done };
  running.push(w);
  return w;
}

/** A handler that waits for its signal to abort, then reports it through `onAbort`. */
const untilAborted =
  (onAbort: () => void, before: () => Promise<unknown> = async () => {}) =>
  async (_p: unknown, ctx: { signal: AbortSignal }) => {
    await before();
    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) resolve();
      ctx.signal.addEventListener("abort", () => resolve());
    }).then(onAbort);
    return { echoed: "", at: "" };
  };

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

describe("worker runtime", () => {
  test("worker completes a ping end to end", async () => {
    await enqueue(db, "ping", { message: "hello" });
    const w = start();
    const [job] = await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    expect(await w.done).toBe("stopped");
    expect(job?.result).toMatchObject({ echoed: "hello" });
  });

  test("debug lines are dropped at info level", async () => {
    await enqueue(db, "ping", { message: "hello" });
    const lines: string[] = [];
    const logger = createLogger({ service: "willy-worker", write: (l) => lines.push(l) });
    const w = start({}, { logger });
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

  test("worker without the capability leaves enrich_dns queued", async () => {
    await enqueue(db, "enrich_dns", { domain: "acme.io" });
    await enqueue(db, "ping", { message: "p" });
    const w = start();
    const jobs = await until((js) => js.some((j) => j.type === "ping" && j.status === "done"));
    w.stop();
    await w.done;
    expect(jobs.find((j) => j.type === "enrich_dns")?.status).toBe("queued");
  });

  test("a throwing handler reports fail and the job is retried", async () => {
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      {},
      {
        handlers: {
          ping: async () => {
            throw new Error("boom");
          },
        },
      },
    );
    const [job] = await until((js) => js.some((j) => j.lastError === "boom"));
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "queued", attempts: 1, lastError: "boom" });
  });

  test("a handler asking to retry later fails the attempt and requeues the job no sooner than asked", async () => {
    await enqueue(db, "ping", { message: "p" });
    const retryAt = new Date(Date.now() + 5 * 60_000);
    const w = start(
      {},
      {
        handlers: {
          ping: async () => {
            throw new RetryLater("robots.txt unavailable", retryAt);
          },
        },
      },
    );
    const [job] = await until((js) => js.some((j) => j.lastError === "robots.txt unavailable"));
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "queued", attempts: 1 });
    const [row] = await db.select({ runAfter: jobs.runAfter }).from(jobs);
    expect(row?.runAfter.toISOString()).toBe(retryAt.toISOString());
  });

  test("a handler failing for good ends the job as failed with attempts left", async () => {
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      {},
      {
        handlers: {
          ping: async () => {
            throw new FinalFailure("empty brief");
          },
        },
      },
    );
    const [job] = await until((js) => js.some((j) => j.lastError === "empty brief"));
    w.stop();
    await w.done;
    expect(job).toMatchObject({ status: "failed", attempts: 1 });
  });

  test("the worker identifies with protocol 2 and reports no qualify prompt", async () => {
    const prompts = basePromptsFor();
    await enqueue(db, "ping", { message: "p" });
    const api = recording();
    const w = start(
      { capabilities: ["net"], lanes: { ...LANE_DEFAULTS, deterministic: 3 } },
      {
        fetch: api.doFetch,
        prompts,
        instance: "loman-host:4242",
        buildVersion: "0.9.1-salesman",
      },
    );
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    const capabilities = ["net", "job:ping", "job:enrich_dns"];
    expect(api.of("identify")).toHaveLength(1);
    const [row] = await sessionRows();
    expect(row).toMatchObject({
      instance: "loman-host:4242",
      buildVersion: "0.9.1-salesman",
      protocolVersion: 2,
      prompts: [],
    });
    expect(row?.capabilities).toEqual(expect.arrayContaining(capabilities));
    expect(row?.lanes).toEqual([
      { lane: "deterministic", limit: 3, capabilities: row?.capabilities ?? [] },
      { lane: "local_llm", limit: 1, capabilities: [] },
      { lane: "remote_llm", limit: 2, capabilities: [] },
      { lane: "metered_api", limit: 4, capabilities: [] },
    ]);
  });

  test("identify is retried with backoff while the API is unreachable, then the worker runs", async () => {
    await enqueue(db, "ping", { message: "p" });
    let failures = 2;
    const flaky = intercept((call) =>
      call === "identify" && failures-- > 0
        ? Promise.reject(new TypeError("connection refused"))
        : undefined,
    );
    const sleeps: number[] = [];
    const w = start({}, { fetch: flaky, sleep: async (ms) => void sleeps.push(ms) });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(sleeps.slice(0, 2)).toEqual([1000, 2000]);
  });

  test("worker retries claim with backoff when the API is down", async () => {
    await enqueue(db, "ping", { message: "p" });
    let failures = 2;
    const flaky = intercept((call) =>
      call === "claim" && failures-- > 0
        ? Promise.reject(new TypeError("connection refused"))
        : undefined,
    );
    const sleeps: number[] = [];
    const w = start({}, { fetch: flaky, sleep: async (ms) => void sleeps.push(ms) });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(sleeps.slice(0, 2)).toEqual([1000, 2000]);
  });

  test("an identify the API refuses with 400 stops the worker as rejected after one try", async () => {
    let identifies = 0;
    const counting = intercept((call) => {
      if (call !== "identify") return undefined;
      identifies++;
      return Promise.resolve(
        Response.json({ error: "invalid_request", issues: [] }, { status: 400 }),
      );
    });
    const outcome = await Promise.race([
      runWorker(config(), { logger: silentLogger, fetch: counting }),
      Bun.sleep(3000).then(() => "timed out"),
    ]);
    expect(outcome).toBe("rejected");
    expect(identifies).toBe(1);
  });

  test("a re-identify the API refuses with 400 stops the worker as rejected", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    let identifies = 0;
    const refuseSecond = intercept((call) => {
      if (call !== "identify" || identifies++ === 0) return undefined;
      return Promise.resolve(
        Response.json({ error: "invalid_request", issues: [] }, { status: 400 }),
      );
    });
    const { done } = start({}, { fetch: refuseSecond });
    await waitFor(async () => (await sessionRows()).length === 1);
    await endSessions();
    const outcome = await Promise.race([done, Bun.sleep(4000).then(() => "timed out")]);
    expect(outcome).toBe("rejected");
    expect(identifies).toBe(2);
  });

  test("401 stops the worker as unauthorized; 426 stops it as unsupported_version", async () => {
    await revoke();
    expect(await runWorker(config(), { logger: silentLogger })).toBe("unauthorized");
    const old = intercept((call) =>
      call === "identify"
        ? Promise.resolve(
            Response.json({ error: "unsupported_version", supported: [2] }, { status: 426 }),
          )
        : undefined,
    );
    expect(await runWorker(config(), { logger: silentLogger, fetch: old })).toBe(
      "unsupported_version",
    );
  });

  test("a token revoked mid-job aborts the handler and stops the worker", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 3 });
    await enqueue(db, "ping", { message: "p" });
    let aborted = false;
    const { done } = start(
      {},
      {
        handlers: {
          ping: untilAborted(
            () => (aborted = true),
            () => revoke(),
          ),
        },
      },
    );
    const outcome = await Promise.race([done, Bun.sleep(3000).then(() => "timed out")]);
    expect(outcome).toBe("unauthorized");
    expect(aborted).toBe(true);
    expect((await listJobs())[0]?.status).toBe("leased");
  });

  test("a clean stop closes the session after its jobs finish", async () => {
    await enqueue(db, "ping", { message: "p" });
    const started = gate();
    const w = start(
      {},
      {
        handlers: {
          ping: async () => {
            started.open();
            await Bun.sleep(300);
            return { echoed: "", at: "" };
          },
        },
      },
    );
    await started.opened;
    w.stop();
    expect(await w.done).toBe("stopped");
    expect((await listJobs())[0]?.status).toBe("done");
    const rows = await sessionRows();
    expect(rows.map((r) => r.endReason)).toEqual(["closed"]);
  });

  test("a stop while a job never finishes aborts it after the grace period, returns it to the queue and closes the session", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 3 });
    await enqueue(db, "ping", { message: "p" });
    const started = gate();
    let aborted = false;
    const w = start(
      {},
      {
        stopGraceMs: 500,
        handlers: {
          ping: untilAborted(
            () => (aborted = true),
            async () => started.open(),
          ),
        },
      },
    );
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

  test("a stop while the API is unreachable still ends as stopped", async () => {
    const down = intercept(() => Promise.reject(new TypeError("connection refused")));
    const w = start({}, { fetch: down });
    await Bun.sleep(50);
    w.stop();
    expect(await w.done).toBe("stopped");
  });
});

describe("session heartbeats", () => {
  test("a running job not in the heartbeat's held is aborted and not reported", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueue(db, "ping", { message: "p" });
    const api = recording();
    let aborted = false;
    const w = start(
      {},
      {
        fetch: api.doFetch,
        handlers: {
          ping: untilAborted(
            () => (aborted = true),
            () => db.execute(sql`UPDATE jobs SET leased_by_session = NULL`),
          ),
        },
      },
    );
    await waitFor(() => aborted, 4000);
    await Bun.sleep(100);
    w.stop();
    await w.done;
    expect([...api.of("complete"), ...api.of("fail"), ...api.of("release")]).toEqual([]);
    expect((await listJobs())[0]?.lastError).toBeNull();
  });

  test("a job held in one reply while its claim response is on the way is not released", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueue(db, "ping", { message: "p" });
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
    const w = start({}, { fetch: ordered });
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

  test("a held job the worker is not running is released", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    const { id } = await enqueue(db, "enrich_dns", { domain: "acme.io" });
    const api = recording();
    const w = start({}, { fetch: api.doFetch, handlers: { ping: done } });
    await waitFor(async () => (await sessionRows()).length === 1);
    const [session] = await sessionRows();
    const { jobs: leased } = await claimLeases(
      db,
      { id: session?.id ?? "" },
      ["job:enrich_dns", "tool:dnsx"],
      [],
      1,
      5,
    );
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
    const w = start(
      {},
      {
        fetch: holding,
        handlers: {
          ping: async (_p, ctx) => {
            started.open();
            await Bun.sleep(1500);
            aborted = ctx.signal.aborted;
            return { echoed: "", at: "" };
          },
        },
      },
    );
    await answered.opened;
    await enqueue(db, "ping", { message: "p" });
    await started.opened;
    deliver.open();
    await until((js) => js[0]?.status === "done");
    w.stop();
    await w.done;
    expect(aborted).toBe(false);
  }, 10_000);

  test("a 410 on any call aborts running jobs, the worker identifies again and keeps working", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueue(db, "ping", { message: "first" });
    let aborted = false;
    let calls = 0;
    const w = start(
      {},
      {
        handlers: {
          ping: async (p, ctx) => {
            if (calls++ > 0) return { echoed: p.message, at: "" };
            return untilAborted(() => (aborted = true), endSessions)(p, ctx);
          },
        },
      },
    );
    await waitFor(() => aborted, 4000);
    await enqueue(db, "ping", { message: "second" });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(await sessionRows()).toHaveLength(2);
  }, 10_000);

  test("concurrent 410s open exactly one new session", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueue(db, "ping", { message: "p" });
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
    const w = start({}, { fetch: held, handlers: { ping: done } });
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

  test("heartbeats failing past the local deadline abort every job and the worker identifies again", async () => {
    await reserve({ heartbeatSeconds: 2, leaseSeconds: 3 });
    await enqueue(db, "ping", { message: "p" });
    let down = true;
    const api = recording();
    const failing = intercept((call, input, init) => {
      if (call === "heartbeat" && down) return Promise.reject(new TypeError("down"));
      return api.doFetch(input, init);
    });
    let aborted = false;
    const w = start(
      {},
      {
        fetch: failing,
        handlers: {
          ping: untilAborted(() => {
            aborted = true;
            down = false;
          }),
        },
      },
    );
    await waitFor(() => aborted, 5000);
    await waitFor(async () => (await sessionRows()).length === 2);
    await Bun.sleep(100);
    w.stop();
    await w.done;
    expect(api.of("complete")).toEqual([]);
  }, 10_000);

  test("a worker whose clock is 10 minutes ahead of the API keeps its session", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 2 });
    await enqueue(db, "ping", { message: "p" });
    const api = recording();
    const w = start(
      {},
      {
        fetch: api.doFetch,
        now: () => Date.now() + 600_000,
        handlers: {
          ping: async () => {
            await Bun.sleep(3500);
            return { echoed: "", at: "" };
          },
        },
      },
    );
    await until((js) => js[0]?.status === "done", 6000);
    w.stop();
    await w.done;
    expect(api.of("heartbeat").length).toBeGreaterThanOrEqual(3);
    expect(await sessionRows()).toHaveLength(1);
  }, 10_000);

  test("a long-poll that returns after a renew starts no handler", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 10 });
    await enqueue(db, "ping", { message: "p" });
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
    const w = start(
      {},
      {
        fetch: holding,
        handlers: {
          ping: async () => {
            handled++;
            return { echoed: "", at: "" };
          },
        },
      },
    );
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

  test("a job whose handler has settled is neither aborted nor released while its complete is in flight", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    await enqueue(db, "ping", { message: "p" });
    const api = recording();
    const slowComplete = intercept((call, input, init) => {
      if (call !== "complete") return api.doFetch(input, init);
      return Bun.sleep(2500).then(() => api.doFetch(input, init));
    });
    const w = start({}, { fetch: slowComplete });
    const [job] = await until((js) => js[0]?.status === "done", 6000);
    w.stop();
    await w.done;
    expect(job?.result).toMatchObject({ echoed: "p" });
    expect(api.of("heartbeat").length).toBeGreaterThanOrEqual(2);
    expect(api.of("release")).toEqual([]);
  }, 10_000);

  test("a slow heartbeat is never overlapped by the next one", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 3 });
    await enqueue(db, "ping", { message: "p" });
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
    const w = start(
      {},
      {
        fetch: slowHeartbeats,
        handlers: {
          ping: async () => {
            await Bun.sleep(3500);
            return { echoed: "", at: "" };
          },
        },
      },
    );
    await until((js) => js.some((j) => j.status === "done"), 6000);
    w.stop();
    await w.done;
    expect(beats).toBeGreaterThan(1);
    expect(maxInFlight).toBe(1);
  }, 10_000);

  test("a job survives one failed heartbeat when the retry succeeds", async () => {
    await reserve({ heartbeatSeconds: 2, leaseSeconds: 10 });
    await enqueue(db, "ping", { message: "p" });
    let beats = 0;
    const failOnce = intercept((call) =>
      call === "heartbeat" && beats++ === 0 ? Promise.reject(new TypeError("down")) : undefined,
    );
    let aborted = false;
    const w = start(
      {},
      {
        fetch: failOnce,
        handlers: {
          ping: async (_p, ctx) => {
            await waitFor(() => beats >= 2, 9000);
            await Bun.sleep(100);
            aborted = ctx.signal.aborted;
            return { echoed: "", at: "" };
          },
        },
      },
    );
    await until((js) => js.some((j) => j.status === "done"), 12_000);
    w.stop();
    await w.done;
    expect(beats).toBeGreaterThanOrEqual(2);
    expect(aborted).toBe(false);
    expect(await sessionRows()).toHaveLength(1);
  }, 15_000);
});

type FakeJob = { id: string; type: string; llm?: LlmRequest; requires?: string[] };
type Claim = { want: string[]; with: string[]; max: number };

/** Whether a claim takes a job: `want` and `with` cover its requirements and `want` names one of them. */
const takes = (claim: Claim, job: FakeJob) => {
  const requires = job.requires ?? [`job:${job.type}`];
  const offered = [...claim.want, ...claim.with];
  return requires.every((r) => offered.includes(r)) && requires.some((r) => claim.want.includes(r));
};

/** An API that identifies, leases from `queue` by claim, and reports every unreported lease as held. */
function fakeApi(queue: FakeJob[]) {
  const claims: Claim[] = [];
  const results: string[] = [];
  const leased = new Map<string, string>();
  const sessionId = crypto.randomUUID();
  const doFetch = (async (input: FetchArgs[0], init?: FetchArgs[1]) => {
    const call = callOf(input, init);
    const id = String(input).match(/\/jobs\/([^/]+)\//)?.[1];
    if (call === "identify") {
      return Response.json(
        {
          sessionId,
          protocolVersion: 2,
          heartbeatSeconds: 30,
          leaseSeconds: 120,
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        },
        { status: 201 },
      );
    }
    if (call === "claim") {
      const claim = JSON.parse(String(init?.body)) as Claim;
      claims.push(claim);
      const taken = queue.filter((j) => takes(claim, j)).slice(0, claim.max);
      for (const j of taken) queue.splice(queue.indexOf(j), 1);
      if (taken.length === 0) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 20);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(init.signal?.reason);
          });
        });
      }
      return Response.json(
        taken.map((j) => {
          const leaseToken = crypto.randomUUID();
          leased.set(j.id, leaseToken);
          return {
            id: j.id,
            type: j.type,
            payload: {},
            llm: j.llm,
            leaseToken,
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            leaseSeconds: 120,
            attempt: 1,
          };
        }),
      );
    }
    if (call === "heartbeat") {
      return Response.json({
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        heartbeatSeconds: 30,
        leaseSeconds: 120,
        held: [...leased].map(([jobId, leaseToken]) => ({ jobId, leaseToken })),
      });
    }
    if (call === "close") return new Response(null, { status: 204 });
    if (id && (call === "complete" || call === "fail" || call === "release")) {
      leased.delete(id);
      results.push(id);
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { claims, results, doFetch };
}

const fakeJob = (type: string): FakeJob => ({ id: crypto.randomUUID(), type });

const done = async () => ({ ok: true });

describe("lease context", () => {
  test("the runner hands the lease's llm request to the handler", async () => {
    const llm: LlmRequest = {
      provider: "ollama",
      model: "qwen3:32b",
      options: { temperature: 0, numCtx: 16384 },
      system: "Sells on a smile and a shoeshine.",
      user: "# Service",
      jsonSchema: { type: "object" },
    };
    const api = fakeApi([{ ...fakeJob("qualify_fit"), llm }]);
    const seen: unknown[] = [];
    const w = start(
      {},
      {
        fetch: api.doFetch,
        handlers: {
          qualify_fit: async (_payload, ctx) => {
            seen.push(ctx.llm);
            return { ok: true };
          },
        },
      },
    );
    await waitFor(() => api.results.length === 1);
    w.stop();
    await w.done;
    expect(seen).toEqual([llm]);
  });
});

/** Handlers held until `release`, counting the most jobs of each type running at once. */
function heldHandlers(results: Record<string, unknown>) {
  const release = gate();
  gates.push(release.open);
  const active = new Map<string, number>();
  const most = new Map<string, number>();
  const handlers = Object.fromEntries(
    Object.entries(results).map(([type, result]) => [
      type,
      async () => {
        const now = (active.get(type) ?? 0) + 1;
        active.set(type, now);
        most.set(type, Math.max(most.get(type) ?? 0, now));
        await release.opened;
        active.set(type, now - 1);
        return result;
      },
    ]),
  );
  return { handlers, release: release.open, active: (t: string) => active.get(t) ?? 0, most };
}

const pinged = { echoed: "", at: "" };
const github = { domain: "loman.example", name: "Loman", githubLinks: [] };
const noSignals = { signals: [] };
const githubRequires = ["net", "cred:github", "job:enrich_github"];

describe("lanes", () => {
  test("the GitHub job counts against metered_api, never deterministic", async () => {
    const queue: FakeJob[] = [{ ...fakeJob("enrich_github"), requires: githubRequires }];
    const api = fakeApi(queue);
    const held = heldHandlers({ enrich_jobs: noSignals, enrich_github: noSignals });
    const w = start(
      {
        capabilities: ["net", "cred:github"],
        lanes: { ...LANE_DEFAULTS, deterministic: 1, metered_api: 1 },
      },
      { fetch: api.doFetch, handlers: held.handlers },
    );
    await waitFor(() => held.active("enrich_github") === 1);
    queue.push({ ...fakeJob("enrich_jobs"), requires: ["net", "job:enrich_jobs"] });
    await waitFor(() => held.active("enrich_jobs") === 1);
    held.release();
    await waitFor(() => api.results.length === 2);
    w.stop();
    await w.done;
  });

  test("no lane runs more than its limit", async () => {
    for (let i = 0; i < 5; i++) await enqueue(db, "ping", { message: `p${i}` });
    const held = heldHandlers({ ping: pinged });
    const w = start({ lanes: { ...LANE_DEFAULTS, deterministic: 2 } }, { handlers: held.handlers });
    await waitFor(() => held.active("ping") === 2);
    await Bun.sleep(300);
    held.release();
    await until((js) => js.length === 5 && js.every((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(held.most.get("ping")).toBe(2);
  });

  test("a full lane does not stop another lane claiming", async () => {
    const queue = [fakeJob("ping")];
    const api = fakeApi(queue);
    const held = heldHandlers({ ping: pinged });
    const w = start(
      {
        capabilities: ["net", "cred:github"],
        lanes: { ...LANE_DEFAULTS, deterministic: 1, metered_api: 1 },
      },
      { fetch: api.doFetch, handlers: { ...held.handlers, enrich_github: async () => noSignals } },
    );
    await waitFor(() => held.active("ping") === 1);
    const githubJob = { ...fakeJob("enrich_github"), requires: githubRequires };
    queue.push(githubJob);
    await waitFor(() => api.results.includes(githubJob.id));
    held.release();
    w.stop();
    await w.done;
  });

  test("an off lane's capabilities are not declared and its jobs are never run", async () => {
    await enqueue(db, "enrich_github", github);
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      { capabilities: ["net", "cred:github"], lanes: { ...LANE_DEFAULTS, metered_api: 0 } },
      { handlers: { ping: async () => pinged, enrich_github: async () => noSignals } },
    );
    await until((js) => js.some((j) => j.type === "ping" && j.status === "done"));
    await Bun.sleep(300);
    w.stop();
    await w.done;
    const [row] = await sessionRows();
    expect(row?.capabilities).not.toContain("cred:github");
    expect(row?.lanes).toContainEqual({ lane: "metered_api", limit: 0, capabilities: [] });
    expect((await listJobs()).find((j) => j.type === "enrich_github")?.status).toBe("queued");
  });

  test("with deterministic off the other lanes still run their jobs", async () => {
    await enqueue(db, "ping", { message: "p" });
    await enqueue(db, "enrich_github", github);
    const w = start(
      { capabilities: ["net", "cred:github"], lanes: { ...LANE_DEFAULTS, deterministic: 0 } },
      { handlers: { ping: async () => pinged, enrich_github: async () => noSignals } },
    );
    await until((js) => js.some((j) => j.type === "enrich_github" && j.status === "done"));
    await Bun.sleep(300);
    w.stop();
    await w.done;
    expect((await listJobs()).find((j) => j.type === "ping")?.status).toBe("queued");
  });

  test("a second fit waits while one runs with the default local_llm limit", async () => {
    const fit = (): FakeJob => ({
      ...fakeJob("qualify_fit"),
      requires: ["llm:ollama:m", "job:qualify_fit"],
    });
    const api = fakeApi([fit(), fit()]);
    let active = 0;
    let most = 0;
    const w = start(
      { capabilities: ["llm:ollama:m"] },
      {
        fetch: api.doFetch,
        handlers: {
          qualify_fit: async () => {
            most = Math.max(most, ++active);
            await Bun.sleep(200);
            active--;
            return { ok: true };
          },
        },
      },
    );
    await waitFor(() => api.results.length === 2);
    w.stop();
    await w.done;
    expect(most).toBe(1);
    expect(
      api.claims.filter((c) => c.want.includes("llm:ollama:m")).every((c) => c.max === 1),
    ).toBe(true);
  });

  test("a session lost while four lanes poll is replaced once", async () => {
    await reserve({ heartbeatSeconds: 1, leaseSeconds: 5 });
    const api = recording();
    const lanes = ["job:ping", "llm:ollama:m", "llm:gemini:m", "cred:github"];
    const claimed = (c: string) =>
      api.of("claim").some((r) => (r.body as { want: string[] }).want.includes(c));
    const w = start(
      { capabilities: ["net", "cred:github", "llm:ollama:m", "llm:gemini:m"] },
      { fetch: api.doFetch, handlers: { ping: async () => pinged } },
    );
    await waitFor(() => lanes.every(claimed));
    const before = api.of("claim").length;
    await endSessions();
    await waitFor(async () => (await sessionRows()).length === 2);
    await waitFor(() =>
      lanes.every((c) =>
        api
          .of("claim")
          .slice(before)
          .some((r) => (r.body as { want: string[] }).want.includes(c)),
      ),
    );
    await Bun.sleep(1500);
    w.stop();
    await w.done;
    expect(await sessionRows()).toHaveLength(2);
  }, 10_000);

  test("a clean stop closes the session after the jobs of every lane finish", async () => {
    await enqueue(db, "ping", { message: "p" });
    await enqueue(db, "enrich_github", github);
    const held = heldHandlers({ ping: pinged, enrich_github: noSignals });
    const w = start({ capabilities: ["net", "cred:github"] }, { handlers: held.handlers });
    await waitFor(() => held.active("ping") === 1 && held.active("enrich_github") === 1);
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

  /** Throws QuotaExhausted on the first call and answers every later one. */
  const quotaOnce = (capability: string) => {
    let calls = 0;
    return async () => {
      if (calls++ === 0) throw new QuotaExhausted(capability);
      return { echoed: "", at: "" };
    };
  };

  /** Passes every call to the API and keeps each claim's `want` and `with`. */
  const claims: Claim[] = [];
  const claimsRecorded = intercept((call, _input, init) => {
    if (call === "claim") claims.push(JSON.parse(String(init?.body)) as Claim);
    return undefined;
  });

  beforeEach(() => {
    claims.length = 0;
  });

  /** The `n`th claim (from 0) of the deterministic lane, the one wanting `job:ping`. */
  async function pingClaim(n: number) {
    const ofLane = () => claims.filter((c) => c.want.includes("job:ping"));
    await waitFor(() => ofLane().length > n);
    return ofLane()[n] as Claim;
  }

  const naming = (capability: string) => (c: Claim) =>
    c.want.includes(capability) || c.with.includes(capability);

  const released = (js: JobRow[]) => js.some((j) => j.lastError?.startsWith("released:"));

  /** Cooldowns that send each start's report through the worker's bound sender. */
  const reportingCooldowns = () => {
    let send: (r: WorkerReport) => Promise<void> = async () => {};
    const cooldowns: Cooldowns = createCooldowns({ onStart: (e) => void send(cooldownReport(e)) });
    return {
      cooldowns,
      bindReport: (s: typeof send) => {
        send = s;
      },
    };
  };

  test("a handler that throws QuotaExhausted releases the job: status queued, attempts 0, no job issue", async () => {
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      { lanes: { ...LANE_DEFAULTS, deterministic: 1 } },
      { handlers: { ping: quota("search:tavily") } },
    );
    const [job] = await until(released);
    w.stop();
    await w.done;
    expect(job).toMatchObject({
      status: "queued",
      attempts: 0,
      lastError: "released: search:tavily quota exhausted",
    });
    expect(await db.select().from(issues)).toEqual([]);
  });

  test("a GitHub job whose handler throws QuotaExhausted is released without using an attempt", async () => {
    await enqueue(db, "enrich_github", github);
    const w = start(
      { capabilities: ["net", "cred:github"], lanes: { ...LANE_DEFAULTS, metered_api: 1 } },
      { handlers: { enrich_github: quota("cred:github") } },
    );
    const [job] = await until(released);
    w.stop();
    await w.done;
    expect(job).toMatchObject({
      status: "queued",
      attempts: 0,
      lastError: "released: cred:github quota exhausted",
    });
    expect(await db.select().from(issues)).toEqual([]);
  });

  test("the capability is left out of the next claim while cooling", async () => {
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      { capabilities: ["net", "search:tavily"], lanes: { ...LANE_DEFAULTS, deterministic: 1 } },
      {
        fetch: claimsRecorded,
        handlers: { ping: quota("search:tavily") },
      },
    );
    await until(released);
    const next = await pingClaim(1);
    w.stop();
    await w.done;
    expect(next.want).not.toContain("search:tavily");
    expect(next.want).toContain("net");
  });

  test("a web search whose only searcher hits its quota files one Issue and leaves search:web out of the next claim", async () => {
    await enqueue(db, "ping", { message: "p" });
    const reporting = reportingCooldowns();
    const tavily: Searcher = {
      provider: "tavily",
      capability: "search:tavily",
      search: async () => {
        throw new QuotaExhausted("search:tavily");
      },
    };
    const ping = (_: unknown, ctx: { signal: AbortSignal }) =>
      webSearch(
        { query: "q", maxResults: 1, excludeDomains: [] },
        { searchers: [tavily], cooldowns: reporting.cooldowns, signal: ctx.signal },
      );
    const w = start(
      { capabilities: ["net", "search:web"], lanes: { ...LANE_DEFAULTS, deterministic: 1 } },
      { fetch: claimsRecorded, handlers: { ping }, ...reporting },
    );
    const [job] = await until(released);
    const next = await pingClaim(1);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && (await db.select().from(issues)).length === 0) {
      await Bun.sleep(50);
    }
    await Bun.sleep(200);
    w.stop();
    await w.done;
    expect(await db.select().from(issues)).toMatchObject([
      { kind: "quota_exhausted", detail: { capability: "search:tavily" } },
    ]);
    expect(next.want).not.toContain("search:web");
    expect(job).toMatchObject({ status: "queued", attempts: 0 });
  });

  test("a cooling prefix hides its models", async () => {
    const cooldowns = createCooldowns();
    cooldowns.start("llm:gemini");
    const w = start(
      {
        capabilities: ["llm:gemini:gemini-3.8-flash", "llm:ollama:qwen3"],
      },
      {
        fetch: claimsRecorded,
        handlers: { ping: done },
        cooldowns,
      },
    );
    const deterministic = await pingClaim(0);
    await waitFor(() => claims.some(naming("llm:ollama:qwen3")));
    w.stop();
    await w.done;
    expect(deterministic.want).toEqual(["job:ping"]);
    expect(claims.some(naming("llm:ollama:qwen3"))).toBe(true);
    expect(claims.some(naming("llm:gemini:gemini-3.8-flash"))).toBe(false);
  });

  test("after the cooldown ends the capability is offered again", async () => {
    let clock = Date.now();
    const cooldowns = createCooldowns({ now: () => clock });
    const metered = { requires: ["search:tavily"] };
    await enqueue(db, "ping", { message: "first" }, metered);
    const w = start(
      { capabilities: ["search:tavily"], lanes: { ...LANE_DEFAULTS, metered_api: 1 } },
      { fetch: claimsRecorded, handlers: { ping: quotaOnce("search:tavily") }, cooldowns },
    );
    await until(released);
    await Bun.sleep(300);
    const whileCooling = claims.filter((c) => c.want.includes("search:tavily")).length;
    clock += 2 * 3_600_000;
    await enqueue(db, "ping", { message: "second" }, metered);
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(whileCooling).toBe(1);
    expect(claims.filter((c) => c.want.includes("search:tavily")).length).toBeGreaterThan(1);
  });

  test("a cooling capability is left out of every lane's claim and returns when the cooldown ends, while another lane keeps claiming jobs of the same type", async () => {
    let clock = Date.now();
    const cooldowns = createCooldowns({ now: () => clock });
    cooldowns.start("llm:gemini");
    for (const model of ["llm:gemini:m", "llm:ollama:m", "llm:gemini:m", "llm:ollama:m"]) {
      await enqueue(db, "ping", { message: model }, { requires: [model] });
    }
    const w = start(
      {},
      {
        fetch: claimsRecorded,
        extraCapabilities: ["llm:gemini:m", "llm:ollama:m"],
        handlers: { ping: async (p) => ({ echoed: p.message, at: "" }) },
        cooldowns,
      },
    );
    const local = await until((js) => js.filter((j) => j.status === "done").length === 2);
    await Bun.sleep(300);
    const queued = (await listJobs()).filter((j) => j.status === "queued").length;
    const gemini = claims.some(naming("llm:gemini:m"));
    clock += 2 * 3_600_000;
    await until((js) => js.every((j) => j.status === "done"), 5000);
    w.stop();
    await w.done;
    expect(local.filter((j) => j.status === "done").map((j) => j.result)).toEqual([
      { echoed: "llm:ollama:m", at: "" },
      { echoed: "llm:ollama:m", at: "" },
    ]);
    expect(queued).toBe(2);
    expect(gemini).toBe(false);
  });

  test("exactly one quota_exhausted report reaches the API for two jobs failing on the same capability", async () => {
    await enqueue(db, "ping", { message: "a" });
    await enqueue(db, "ping", { message: "b" });
    const w = start(
      { lanes: { ...LANE_DEFAULTS, deterministic: 2 } },
      { handlers: { ping: quota("search:tavily") }, ...reportingCooldowns() },
    );
    await until((js) => js.filter((j) => j.lastError?.startsWith("released:")).length === 2);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && (await db.select().from(issues)).length === 0) {
      await Bun.sleep(50);
    }
    await Bun.sleep(200);
    w.stop();
    await w.done;
    expect(await db.select().from(issues)).toMatchObject([
      { kind: "quota_exhausted", source: "worker", count: 1 },
    ]);
  });

  test("the release reason and the report carry the capability and never the provider's response body", async () => {
    const body = '{"error":{"message":"Quota exceeded for wly-secret-project"}}';
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      { lanes: { ...LANE_DEFAULTS, deterministic: 1 } },
      {
        handlers: {
          ping: async () => {
            throw Object.assign(new QuotaExhausted("llm:gemini", { rejectedKey: true }), {
              cause: new Error(body),
            });
          },
        },
        ...reportingCooldowns(),
      },
    );
    const [job] = await until(released);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && (await db.select().from(issues)).length === 0) {
      await Bun.sleep(50);
    }
    w.stop();
    await w.done;
    expect(job?.lastError).toBe("released: llm:gemini key rejected");
    const [issue] = await db.select().from(issues);
    expect(issue?.lastMessage).toBe("worker w: llm:gemini key rejected");
    expect(issue?.detail).toMatchObject({ capability: "llm:gemini" });
    expect(JSON.stringify(issue)).not.toContain("wly-secret-project");
  });

  test("an unavailable capability releases its jobs without an attempt, leaves the capability out while cooling, and files one capability_unavailable issue", async () => {
    const capability = "embed:m";
    for (const message of ["a", "b"]) {
      await enqueue(db, "ping", { message }, { requires: [capability] });
    }
    const w = start(
      { capabilities: [capability], lanes: { ...LANE_DEFAULTS, deterministic: 2 } },
      {
        fetch: claimsRecorded,
        handlers: {
          ping: async () => {
            throw new CapabilityUnavailable(capability, "downloading x answered 503");
          },
        },
        ...reportingCooldowns(),
      },
    );
    await until((js) => js.some((j) => j.lastError?.startsWith("released:")));
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && (await db.select().from(issues)).length === 0) {
      await Bun.sleep(50);
    }
    await Bun.sleep(300);
    const last = claims.at(-1);
    w.stop();
    await w.done;
    const after = await listJobs();
    expect(after.every((j) => j.status === "queued" && j.attempts === 0)).toBe(true);
    expect(after.map((j) => j.lastError)).toContain(
      "released: embed:m unavailable: downloading x answered 503",
    );
    expect(last && naming(capability)(last)).toBe(false);
    expect(await db.select().from(issues)).toMatchObject([
      { kind: "capability_unavailable", source: "worker", count: 1 },
    ]);
  });

  test("a release that loses its lease is dropped and the worker carries on", async () => {
    await enqueue(db, "ping", { message: "lost" });
    let calls = 0;
    const w = start(
      { lanes: { ...LANE_DEFAULTS, deterministic: 1 } },
      {
        handlers: {
          ping: async () => {
            if (calls++ > 0) return { echoed: "", at: "" };
            await db.execute(sql`UPDATE jobs SET lease_token = gen_random_uuid()`);
            throw new QuotaExhausted("search:tavily");
          },
        },
      },
    );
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
