import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { enqueue } from "../../api/src/jobs/queue";
import { serveOptions } from "../../api/src/serve";
import { createWorkerToken } from "../../api/src/workers/tokens";
import { testApp } from "../../api/test/helpers";
import type { WorkerConfig } from "../src/config";
import { type Logger, runWorker } from "../src/runner";

type Db = Awaited<ReturnType<typeof testApp>>["db"];
type JobRow = {
  id: string;
  type: string;
  status: string;
  attempts: number;
  lastError: string | null;
  result: unknown;
};

const silent: Logger = { error() {}, info() {}, debug() {} };

let db: Db;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let workerId: string;
let token: string;

beforeEach(async () => {
  const { app, db: testDb } = await testApp();
  db = testDb;
  server = Bun.serve(serveOptions(app, { port: 0 }));
  baseUrl = `http://localhost:${server.port}`;
  ({ id: workerId, token } = await createWorkerToken(db, "w"));
});

afterEach(async () => {
  await server.stop(true);
});

const config = (over: Partial<WorkerConfig> = {}): WorkerConfig => ({
  apiUrl: baseUrl,
  token,
  capabilities: [],
  concurrency: 2,
  leaseHeartbeatSeconds: 20,
  ...over,
});

const listJobs = async (): Promise<JobRow[]> =>
  (await (await fetch(`${baseUrl}/jobs`)).json()) as JobRow[];

async function until(check: (jobs: JobRow[]) => boolean) {
  for (let i = 0; i < 100; i++) {
    const jobs = await listJobs();
    if (check(jobs)) return jobs;
    await Bun.sleep(50);
  }
  throw new Error("condition not met");
}

function start(over: Partial<WorkerConfig> = {}, opts: Parameters<typeof runWorker>[1] = {}) {
  const ctl = new AbortController();
  const done = runWorker(config(over), { logger: silent, signal: ctl.signal, ...opts });
  return { stop: () => ctl.abort(), done };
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

  test("worker without the capability leaves echo_llm queued", async () => {
    await enqueue(db, "echo_llm", { prompt: "x" });
    await enqueue(db, "ping", { message: "p" });
    const w = start();
    const jobs = await until((js) => js.some((j) => j.type === "ping" && j.status === "done"));
    w.stop();
    await w.done;
    expect(jobs.find((j) => j.type === "echo_llm")?.status).toBe("queued");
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
    await fetch(`${baseUrl}/workers/${workerId}/revoke`, { method: "POST" });
    expect(await runWorker(config(), { logger: silent })).toBe("unauthorized");
  });

  test("a token revoked mid-job aborts the handler and stops the worker", async () => {
    await enqueue(db, "ping", { message: "p" });
    let aborted = false;
    const done = runWorker(config({ leaseHeartbeatSeconds: 0.05 }), {
      logger: silent,
      handlers: {
        ping: async (_p, ctx) => {
          await fetch(`${baseUrl}/workers/${workerId}/revoke`, { method: "POST" });
          await new Promise((resolve) =>
            ctx.signal.addEventListener("abort", () => {
              aborted = true;
              resolve(null);
            }),
          );
          return { echoed: "", at: "" };
        },
      },
    });
    const outcome = await Promise.race([done, Bun.sleep(2000).then(() => "timed out")]);
    expect(outcome).toBe("unauthorized");
    expect(aborted).toBe(true);
    expect((await listJobs())[0]?.status).toBe("leased");
  });

  test("a slow heartbeat is never overlapped by the next one", async () => {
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
      { leaseHeartbeatSeconds: 0.02 },
      {
        fetch: slowHeartbeats,
        handlers: {
          ping: async () => {
            await Bun.sleep(500);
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
  });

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
    await enqueue(db, "ping", { message: "p" });
    let aborted = false;
    const w = start(
      { leaseHeartbeatSeconds: 0.05 },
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
});
