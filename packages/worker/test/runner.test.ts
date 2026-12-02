import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ResolvedLlmTask } from "@willy/shared";
import { createLogger, silentLogger } from "@willy/shared/log";
import { desc, eq, sql } from "drizzle-orm";
import { issues, jobs, workers } from "../../api/src/db/schema";
import { issueRecorder } from "../../api/src/issues/record";
import { enqueue } from "../../api/src/jobs/queue";
import { serveOptions } from "../../api/src/serve";
import { createWorkerToken } from "../../api/src/workers/tokens";
import { testApp, testDb } from "../../api/test/helpers";
import { ApiClient } from "../src/client";
import type { WorkerConfig } from "../src/config";
import { type Cooldowns, createCooldowns } from "../src/cooldowns";
import { QuotaExhausted } from "../src/quota";
import { quotaReport, sendReports } from "../src/report";
import { runWorker } from "../src/runner";

type Db = Awaited<ReturnType<typeof testApp>>["db"];
type JobRow = {
  id: string;
  type: string;
  status: string;
  attempts: number;
  lastError: string | null;
  result: unknown;
};

let db: Db;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let workerId: string;
let token: string;
let running: { stop: () => void; done: Promise<unknown> }[] = [];
let revoke: () => Promise<Response>;

async function serve(leaseSeconds?: number) {
  const { app, db: appDb } = await testApp({
    leaseSeconds,
    issues: issueRecorder(await testDb(), silentLogger),
  });
  db = appDb;
  server = Bun.serve(serveOptions(app, { port: 0 }));
  baseUrl = `http://localhost:${server.port}`;
  ({ id: workerId, token } = await createWorkerToken(db, "w"));
  revoke = async () => app.request(`/workers/${workerId}/revoke`, { method: "POST" });
}

beforeEach(async () => {
  await serve();
});

afterEach(async () => {
  for (const w of running) w.stop();
  await Promise.all(running.map((w) => w.done));
  running = [];
  await server.stop(true);
});

const config = (over: Partial<WorkerConfig> = {}): WorkerConfig => ({
  apiUrl: baseUrl,
  token,
  capabilities: [],
  concurrency: 2,
  logLevel: "info",
  logPretty: false,
  ...over,
});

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

async function until(check: (jobs: JobRow[]) => boolean) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const jobs = await listJobs();
    if (check(jobs)) return jobs;
    await Bun.sleep(50);
  }
  throw new Error("condition not met");
}

function start(over: Partial<WorkerConfig> = {}, opts: Parameters<typeof runWorker>[1] = {}) {
  const ctl = new AbortController();
  const done = runWorker(config(over), { logger: silentLogger, signal: ctl.signal, ...opts });
  const w = { stop: () => ctl.abort(), done };
  running.push(w);
  return w;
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
    expect(records.map((r) => r.msg)).toEqual(["worker started", "worker stopped"]);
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

  test("worker stops on 401", async () => {
    await revoke();
    expect(await runWorker(config(), { logger: silentLogger })).toBe("unauthorized");
  });

  test("a token revoked mid-job aborts the handler and stops the worker", async () => {
    await server.stop(true);
    await serve(1);
    await enqueue(db, "ping", { message: "p" });
    let aborted = false;
    const { done } = start(
      {},
      {
        handlers: {
          ping: async (_p, ctx) => {
            await revoke();
            await new Promise((resolve) =>
              ctx.signal.addEventListener("abort", () => {
                aborted = true;
                resolve(null);
              }),
            );
            return { echoed: "", at: "" };
          },
        },
      },
    );
    const outcome = await Promise.race([done, Bun.sleep(2000).then(() => "timed out")]);
    expect(outcome).toBe("unauthorized");
    expect(aborted).toBe(true);
    expect((await listJobs())[0]?.status).toBe("leased");
  });

  test("a slow heartbeat is never overlapped by the next one", async () => {
    await server.stop(true);
    await serve(3);
    await enqueue(db, "ping", { message: "p" });
    let inFlight = 0;
    let maxInFlight = 0;
    let beats = 0;
    const slowHeartbeats: typeof fetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (!String(input).endsWith("/heartbeat")) return fetch(input, init);
      inFlight++;
      beats++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(100);
      inFlight--;
      return fetch(input, init);
    }) as typeof fetch;
    const w = start(
      {},
      {
        fetch: slowHeartbeats,
        handlers: {
          ping: async () => {
            await Bun.sleep(2500);
            return { echoed: "", at: "" };
          },
        },
      },
    );
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(beats).toBeGreaterThan(1);
    expect(maxInFlight).toBe(1);
  }, 10_000);

  test("worker retries claim with backoff when the API is down", async () => {
    await enqueue(db, "ping", { message: "p" });
    let failures = 2;
    const flaky: typeof fetch = ((
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (failures-- > 0) return Promise.reject(new TypeError("connection refused"));
      return fetch(input, init);
    }) as typeof fetch;
    const sleeps: number[] = [];
    const w = start({}, { fetch: flaky, sleep: async (ms) => void sleeps.push(ms) });
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(sleeps.slice(0, 2)).toEqual([1000, 2000]);
  });

  test("a heartbeat on a lost lease aborts the running handler", async () => {
    await server.stop(true);
    await serve(1);
    await enqueue(db, "ping", { message: "p" });
    let aborted = false;
    const w = start(
      {},
      {
        handlers: {
          ping: async (_p, ctx) => {
            await db.execute(sql`UPDATE jobs SET lease_token = gen_random_uuid()`);
            await new Promise((resolve) =>
              ctx.signal.addEventListener("abort", () => {
                aborted = true;
                resolve(null);
              }),
            );
            return { echoed: "", at: "" };
          },
        },
      },
    );
    for (let i = 0; i < 100 && !aborted; i++) await Bun.sleep(50);
    w.stop();
    await w.done;
    expect(aborted).toBe(true);
  });

  test("a job survives one hung heartbeat when the retry succeeds", async () => {
    await server.stop(true);
    await serve(3);
    await enqueue(db, "ping", { message: "p" });
    let beats = 0;
    const hanging: typeof fetch = ((
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (!String(input).endsWith("/heartbeat")) return fetch(input, init);
      beats++;
      if (beats > 1) return fetch(input, init);
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      );
    }) as typeof fetch;
    let aborted = false;
    const w = start(
      {},
      {
        fetch: hanging,
        handlers: {
          ping: async (_p, ctx) => {
            await Bun.sleep(3500);
            aborted = ctx.signal.aborted;
            return { echoed: "", at: "" };
          },
        },
      },
    );
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
    expect(beats).toBeGreaterThanOrEqual(2);
    expect(aborted).toBe(false);
  }, 10_000);

  test("a job whose heartbeats keep failing past the lease is aborted and dropped", async () => {
    await server.stop(true);
    await serve(1);
    await enqueue(db, "ping", { message: "p" });
    const noHeartbeats: typeof fetch = ((
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (String(input).endsWith("/heartbeat")) return Promise.reject(new TypeError("down"));
      return fetch(input, init);
    }) as typeof fetch;
    let aborted = false;
    let resultPosts = 0;
    let beatsAtAbort = -1;
    let beatAttempts = 0;
    const counting: typeof fetch = ((
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (String(input).endsWith("/result")) resultPosts++;
      if (String(input).endsWith("/heartbeat")) beatAttempts++;
      return noHeartbeats(input, init);
    }) as typeof fetch;
    const w = start(
      {},
      {
        fetch: counting,
        handlers: {
          ping: async (_p, ctx) => {
            await new Promise((resolve) =>
              ctx.signal.addEventListener("abort", () => {
                aborted = true;
                beatsAtAbort = beatAttempts;
                resolve(null);
              }),
            );
            return { echoed: "", at: "" };
          },
        },
      },
    );
    for (let i = 0; i < 100 && !aborted; i++) await Bun.sleep(50);
    await Bun.sleep(100);
    w.stop();
    await w.done;
    expect(aborted).toBe(true);
    expect(resultPosts).toBe(0);
    expect(beatAttempts).toBe(beatsAtAbort);
  });
});

type FakeJob = { id: string; type: string; llm?: ResolvedLlmTask };
type Claim = { capabilities: string[]; max: number; prompts?: unknown[] };

function fakeApi(queue: FakeJob[], opts: { leaseSeconds?: number; ignoreMax?: boolean } = {}) {
  const claims: Claim[] = [];
  const heartbeats: { id: string; at: number }[] = [];
  const results: string[] = [];
  const leaseSeconds = opts.leaseSeconds ?? 30;
  const doFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const id = url.match(/\/jobs\/([^/]+)\/(heartbeat|result|fail)$/)?.[1];
    if (url.endsWith("/jobs/claim")) {
      const claim = JSON.parse(String(init?.body)) as Claim;
      claims.push(claim);
      const offered = queue.filter((j) => claim.capabilities.includes(`job:${j.type}`));
      const taken = opts.ignoreMax ? offered : offered.slice(0, claim.max);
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
        taken.map((j) => ({
          id: j.id,
          type: j.type,
          payload: {},
          llm: j.llm,
          leaseToken: crypto.randomUUID(),
          leaseExpiresAt: new Date(Date.now() + leaseSeconds * 1000).toISOString(),
          leaseSeconds,
          attempt: 1,
        })),
      );
    }
    if (url.endsWith("/heartbeat") && id) {
      heartbeats.push({ id, at: Date.now() });
      return Response.json({ leaseSeconds });
    }
    if (id) {
      results.push(id);
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { claims, heartbeats, results, doFetch };
}

const fakeJob = (type: string): FakeJob => ({ id: crypto.randomUUID(), type });

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await Bun.sleep(10);
  }
}

const done = async () => ({ ok: true });

describe("lease context", () => {
  test("the runner hands the lease's llm config to the handler", async () => {
    const llm: ResolvedLlmTask = {
      provider: "ollama",
      model: "qwen3:32b",
      fragments: ["Sells on a smile and a shoeshine."],
      options: { temperature: 0, numCtx: 16384 },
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

describe("base prompts", () => {
  test("the runner reports its base prompts with each claim", async () => {
    const prompts = [{ task: "qualify", version: "qualify-v2", template: "Judge {{guidance}}" }];
    const api = fakeApi([]);
    const w = start({}, { fetch: api.doFetch, handlers: { ping: done }, prompts });
    await waitFor(() => api.claims.length > 0);
    w.stop();
    await w.done;
    expect(api.claims[0]?.prompts).toEqual(prompts);
  });
});

describe("exclusive job types", () => {
  test("claims ask for one job while a fit could be claimed", async () => {
    const api = fakeApi([]);
    const w = start(
      { concurrency: 3 },
      { fetch: api.doFetch, handlers: { ping: done, qualify_fit: done } },
    );
    await waitFor(() => api.claims.length > 0);
    w.stop();
    await w.done;
    expect(api.claims[0]?.max).toBe(1);

    const plain = fakeApi([]);
    const p = start(
      { concurrency: 3 },
      { fetch: plain.doFetch, handlers: { ping: done, qualify_fit: done }, exclusive: [] },
    );
    await waitFor(() => plain.claims.length > 0);
    p.stop();
    await p.done;
    expect(plain.claims[0]?.max).toBe(3);
  });

  test("two fits from one claim never overlap", async () => {
    const [first, second] = [fakeJob("qualify_fit"), fakeJob("qualify_fit")];
    const api = fakeApi([first, second] as FakeJob[], { leaseSeconds: 1, ignoreMax: true });
    let active = 0;
    let maxActive = 0;
    const starts: number[] = [];
    const w = start(
      { concurrency: 2 },
      {
        fetch: api.doFetch,
        handlers: {
          qualify_fit: async () => {
            starts.push(Date.now());
            active++;
            maxActive = Math.max(maxActive, active);
            await Bun.sleep(600);
            active--;
            return { ok: true };
          },
        },
      },
    );
    await waitFor(() => api.results.length === 2);
    w.stop();
    await w.done;
    expect(maxActive).toBe(1);
    const beatsOf = (id: string | undefined) => api.heartbeats.filter((h) => h.id === id);
    expect(beatsOf(first?.id).length).toBeGreaterThan(0);
    const waiting = api.results[0] === first?.id ? second : first;
    expect(beatsOf(waiting?.id)[0]?.at).toBeLessThan(starts[1] ?? 0);
  });

  test("an enrich job runs beside a fit", async () => {
    const api = fakeApi([fakeJob("qualify_fit"), fakeJob("enrich_dns")]);
    let enriched: () => void = () => {};
    const enrichDone = new Promise<void>((resolve) => {
      enriched = resolve;
    });
    const w = start(
      { concurrency: 2 },
      {
        fetch: api.doFetch,
        handlers: {
          qualify_fit: async () => {
            await enrichDone;
            return { ok: true };
          },
          enrich_dns: async () => {
            enriched();
            return { ok: true };
          },
        },
      },
    );
    await waitFor(() => api.results.length === 2);
    w.stop();
    await w.done;
    expect(api.claims[0]).toMatchObject({ max: 1 });
    expect(api.claims[0]?.capabilities).toContain("job:qualify_fit");
    expect(api.claims[1]).toMatchObject({ max: 1 });
    expect(api.claims[1]?.capabilities).not.toContain("job:qualify_fit");
    expect(api.claims[1]?.capabilities).toContain("job:enrich_dns");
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

  const storedCapabilities = async () => {
    const [row] = await db
      .select({ capabilities: workers.capabilities })
      .from(workers)
      .where(eq(workers.id, workerId));
    return row?.capabilities ?? [];
  };

  async function offeredUntil(check: (caps: string[]) => boolean) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const caps = await storedCapabilities();
      if (check(caps)) return caps;
      await Bun.sleep(50);
    }
    throw new Error("condition not met");
  }

  const released = (js: JobRow[]) => js.some((j) => j.lastError?.startsWith("released:"));

  const reportingCooldowns = (): Cooldowns => {
    const client = new ApiClient(baseUrl, token);
    return createCooldowns({
      onStart: (e) => void sendReports(client, [quotaReport(e)], silentLogger),
    });
  };

  test("a handler that throws QuotaExhausted releases the job: status queued, attempts 0, no job issue", async () => {
    await enqueue(db, "ping", { message: "p" });
    const w = start({ concurrency: 1 }, { handlers: { ping: quota("search:tavily") } });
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

  test("the capability and its job type are left out of the next claim while cooling", async () => {
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      { concurrency: 1, capabilities: ["net", "search:tavily"] },
      {
        handlers: { ping: quota("search:tavily"), enrich_jobs: done },
        tiers: { enrich_jobs: ["search:tavily"] },
      },
    );
    await until(released);
    const caps = await offeredUntil((c) => !c.includes("search:tavily"));
    w.stop();
    await w.done;
    expect(caps).not.toContain("job:enrich_jobs");
    expect(caps).toContain("job:ping");
    expect(caps).toContain("net");
  });

  test("a job type stays offered while one of its tiers is not cooling", async () => {
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      { concurrency: 1, capabilities: ["net", "search:tavily", "llm:ollama:qwen3"] },
      {
        handlers: { ping: quota("search:tavily"), enrich_jobs: done },
        tiers: { enrich_jobs: ["search:tavily", "llm:ollama"] },
      },
    );
    await until(released);
    const caps = await offeredUntil((c) => !c.includes("search:tavily"));
    w.stop();
    await w.done;
    expect(caps).toContain("job:enrich_jobs");
    expect(caps).toContain("llm:ollama:qwen3");
  });

  test("a cooling prefix hides its model capability and the tier that depends on it", async () => {
    await enqueue(db, "ping", { message: "p" });
    const w = start(
      {
        concurrency: 1,
        capabilities: ["llm:gemini:gemini-3.8-flash", "facts:search-gemini", "facts:search-local"],
      },
      {
        handlers: { ping: quota("llm:gemini") },
        hiddenBy: { "facts:search-gemini": "llm:gemini" },
      },
    );
    await until(released);
    const caps = await offeredUntil((c) => !c.includes("llm:gemini:gemini-3.8-flash"));
    w.stop();
    await w.done;
    expect(caps).not.toContain("facts:search-gemini");
    expect(caps).toContain("facts:search-local");
    expect(caps).toContain("job:ping");
  });

  test("after the cooldown ends the capability is offered again", async () => {
    let clock = Date.now();
    const cooldowns = createCooldowns({ now: () => clock });
    await enqueue(db, "ping", { message: "first" });
    const w = start(
      { concurrency: 1, capabilities: ["search:tavily"] },
      { handlers: { ping: quotaOnce("search:tavily") }, cooldowns },
    );
    await until(released);
    await offeredUntil((c) => !c.includes("search:tavily"));
    clock += 2 * 3_600_000;
    await enqueue(db, "ping", { message: "second" });
    await until((js) => js.some((j) => j.status === "done"));
    const caps = await offeredUntil((c) => c.includes("search:tavily"));
    w.stop();
    await w.done;
    expect(caps).toContain("search:tavily");
  });

  test("a worker whose every job type is cooling claims again once the cooldown ends", async () => {
    let clock = Date.now();
    const cooldowns = createCooldowns({ now: () => clock });
    await enqueue(db, "ping", { message: "first" });
    const w = start(
      { concurrency: 1 },
      {
        handlers: { ping: quotaOnce("search:tavily") },
        tiers: { ping: ["search:tavily"] },
        cooldowns,
      },
    );
    await until(released);
    await enqueue(db, "ping", { message: "second" });
    await Bun.sleep(300);
    expect((await listJobs()).some((j) => j.status === "done")).toBe(false);
    clock += 2 * 3_600_000;
    await until((js) => js.some((j) => j.status === "done"));
    w.stop();
    await w.done;
  });

  test("exactly one quota_exhausted report reaches the API for two jobs failing on the same capability", async () => {
    await enqueue(db, "ping", { message: "a" });
    await enqueue(db, "ping", { message: "b" });
    const w = start(
      { concurrency: 2 },
      { handlers: { ping: quota("search:tavily") }, cooldowns: reportingCooldowns() },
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
      { concurrency: 1 },
      {
        handlers: {
          ping: async () => {
            throw Object.assign(new QuotaExhausted("llm:gemini", { rejectedKey: true }), {
              cause: new Error(body),
            });
          },
        },
        cooldowns: reportingCooldowns(),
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

  test("an API without the release route gets fail with the same text", async () => {
    for (const status of [404, 401]) {
      await db.delete(jobs);
      await enqueue(db, "ping", { message: "p" });
      const oldApi: typeof fetch = ((
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        if (String(input).endsWith("/release")) {
          return Promise.resolve(Response.json({ error: "not_found" }, { status }));
        }
        return fetch(input, init);
      }) as typeof fetch;
      const w = start(
        { concurrency: 1 },
        { fetch: oldApi, handlers: { ping: quota("search:tavily") } },
      );
      const [job] = await until(released);
      w.stop();
      expect(await w.done).toBe("stopped");
      expect(job).toMatchObject({
        status: "queued",
        attempts: 1,
        lastError: "released: search:tavily quota exhausted",
      });
    }
  });

  test("a release that loses its lease is dropped and the worker carries on", async () => {
    await enqueue(db, "ping", { message: "lost" });
    let calls = 0;
    const w = start(
      { concurrency: 1 },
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
