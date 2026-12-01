import { type BasePrompt, type ClaimedJob, type JobType, jobDefinition } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import {
  ApiClient,
  ApiUnavailableError,
  LeaseLostError,
  ResultRejectedError,
  UnauthorizedError,
} from "./client";
import type { WorkerConfig } from "./config";
import { handlers as defaultHandlers, type Handlers } from "./handlers";

export interface RunOptions {
  handlers?: Handlers;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
  extraCapabilities?: string[];
  /** Job types that never run two at a time on this worker. */
  exclusive?: JobType[];
  /** Base prompts reported with each claim. */
  prompts?: BasePrompt[];
}

const CLAIM_WAIT_SECONDS = 25;
const MAX_ERROR_LENGTH = 2000;
const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runWorker(
  config: WorkerConfig,
  opts: RunOptions = {},
): Promise<"stopped" | "unauthorized"> {
  const handlers = opts.handlers ?? defaultHandlers;
  const log = opts.logger ?? silentLogger;
  const sleep = opts.sleep ?? defaultSleep;
  const client = new ApiClient(config.apiUrl, config.token, opts.fetch);
  const capabilities = [
    ...new Set([
      ...config.capabilities,
      ...(opts.extraCapabilities ?? []),
      ...Object.keys(handlers).map((t) => `job:${t}`),
    ]),
  ];

  const exclusive = (opts.exclusive ?? ["qualify_fit"]).filter((t) =>
    capabilities.includes(`job:${t}`),
  );
  const runningByType = new Map<string, number>();
  const locks = new Map<string, Promise<unknown>>();

  const stop = new AbortController();
  const stopped = new Promise<void>((resolve) =>
    stop.signal.addEventListener("abort", () => resolve()),
  );
  opts.signal?.addEventListener("abort", () => stop.abort());
  if (opts.signal?.aborted) stop.abort();

  const running = new Set<Promise<void>>();
  const revoked = new AbortController();
  let backoff = MIN_BACKOFF_MS;
  const onUnauthorized = () => {
    revoked.abort();
    stop.abort();
  };

  const runJob = async (job: ClaimedJob) => {
    runningByType.set(job.type, (runningByType.get(job.type) ?? 0) + 1);
    try {
      await executeJob(client, job, {
        handlers,
        log,
        revoked: revoked.signal,
        onUnauthorized,
        locks: exclusive.includes(job.type as JobType) ? locks : undefined,
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) onUnauthorized();
      else log.error({ err, jobId: job.id }, "reporting a job result failed");
    } finally {
      runningByType.set(job.type, (runningByType.get(job.type) ?? 1) - 1);
    }
  };

  log.info({ capabilities }, "worker started");
  while (!stop.signal.aborted) {
    const free = config.concurrency - running.size;
    const busy = exclusive.filter((t) => (runningByType.get(t) ?? 0) > 0);
    const offered = capabilities.filter((c) => !busy.some((t) => c === `job:${t}`));
    if (free <= 0 || !offered.some((c) => c.startsWith("job:"))) {
      await Promise.race([...running, stopped]);
      continue;
    }
    const max = exclusive.length > busy.length ? 1 : free;
    try {
      const claimed = await client.claim(
        offered,
        max,
        CLAIM_WAIT_SECONDS,
        stop.signal,
        opts.prompts,
      );
      backoff = MIN_BACKOFF_MS;
      for (const job of claimed) {
        log.debug({ jobId: job.id, type: job.type, attempt: job.attempt }, "claimed job");
        const p = runJob(job).finally(() => running.delete(p));
        running.add(p);
      }
    } catch (err) {
      if (stop.signal.aborted) break;
      if (err instanceof UnauthorizedError) {
        onUnauthorized();
        break;
      }
      log.error({ err, retryInMs: backoff }, "claim failed");
      await Promise.race([sleep(backoff), stopped]);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }
  await Promise.all(running);
  if (revoked.signal.aborted) {
    log.error("worker token rejected; stopping");
    return "unauthorized";
  }
  log.info("worker stopped");
  return "stopped";
}

interface JobContext {
  handlers: Handlers;
  log: Logger;
  revoked: AbortSignal;
  onUnauthorized: () => void;
  /** Per-type locks that serialise handlers of an exclusive job type. */
  locks?: Map<string, Promise<unknown>>;
}

async function executeJob(client: ApiClient, job: ClaimedJob, ctx: JobContext): Promise<void> {
  const { handlers, log, revoked } = ctx;
  const handler = jobDefinition(job.type) && handlers[job.type as keyof Handlers];
  if (!handler) {
    await reportFail(client, job, `no handler for job type ${job.type}`, log);
    return;
  }
  const abort = new AbortController();
  const onRevoked = () => abort.abort();
  revoked.addEventListener("abort", onRevoked);
  let leaseLost = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let deadline = Date.now() + job.leaseSeconds * 1000;
  let leaseSeconds = job.leaseSeconds;
  const dropJob = () => {
    leaseLost = true;
    abort.abort();
  };
  const scheduleBeat = (delayMs: number) => {
    if (!abort.signal.aborted && delayMs > 0) timer = setTimeout(beat, delayMs);
  };
  const setDeadline = (at: number) => {
    deadline = at;
    clearTimeout(expiry);
    expiry = setTimeout(
      () => {
        log.debug({ jobId: job.id }, "lease expired locally");
        dropJob();
      },
      Math.max(0, at - Date.now()),
    );
  };
  const beat = async () => {
    if (abort.signal.aborted) return;
    const sentAt = Date.now();
    const timeoutMs = Math.min(10_000, (leaseSeconds * 1000) / 6, deadline - sentAt);
    try {
      const res = await client.heartbeat(job.id, job.leaseToken, Math.max(1, timeoutMs));
      log.debug({ jobId: job.id }, "heartbeat");
      if (abort.signal.aborted) return;
      leaseSeconds = res.leaseSeconds;
      setDeadline(sentAt + leaseSeconds * 1000);
      scheduleBeat((leaseSeconds * 1000) / 3);
      return;
    } catch (err) {
      if (err instanceof LeaseLostError) {
        dropJob();
      } else if (err instanceof UnauthorizedError) {
        ctx.onUnauthorized();
      } else {
        log.debug({ err, jobId: job.id }, "heartbeat failed");
      }
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs >= 1000) scheduleBeat(Math.min((leaseSeconds * 1000) / 12, remainingMs));
  };
  setDeadline(deadline);
  scheduleBeat((leaseSeconds * 1000) / 3);

  let outcome: { ok: true; value: unknown } | { ok: false; error: string };
  try {
    const run = () =>
      handler(job.payload, {
        signal: abort.signal,
        log: (msg) => log.debug({ jobId: job.id }, msg),
        llm: job.llm,
      });
    const value = await (ctx.locks ? serialize(ctx.locks, job.type, run, abort.signal) : run());
    outcome = { ok: true, value };
  } catch (err) {
    outcome = { ok: false, error: errorMessage(err) };
  } finally {
    abort.abort();
    clearTimeout(timer);
    clearTimeout(expiry);
    revoked.removeEventListener("abort", onRevoked);
  }
  if (revoked.aborted) {
    log.debug({ jobId: job.id }, "job dropped; worker token rejected");
    return;
  }
  if (leaseLost) {
    log.debug({ jobId: job.id }, "lease lost; dropping job");
    return;
  }
  if (outcome.ok) await reportResult(client, job, outcome.value, log);
  else await reportFail(client, job, outcome.error, log);
}

async function reportResult(client: ApiClient, job: ClaimedJob, value: unknown, log: Logger) {
  try {
    await client.result(job.id, job.leaseToken, value);
    log.debug({ jobId: job.id }, "job done");
  } catch (err) {
    swallowReportError(err, job, log);
  }
}

async function reportFail(client: ApiClient, job: ClaimedJob, error: string, log: Logger) {
  try {
    await client.fail(job.id, job.leaseToken, error.slice(0, MAX_ERROR_LENGTH));
    log.debug({ jobId: job.id, error }, "job failed");
  } catch (err) {
    swallowReportError(err, job, log);
  }
}

/** Lost leases, rejected results and an unreachable API end the attempt without stopping the worker. */
function swallowReportError(err: unknown, job: ClaimedJob, log: Logger) {
  if (err instanceof UnauthorizedError) throw err;
  if (err instanceof LeaseLostError || err instanceof ResultRejectedError) {
    log.debug({ jobId: job.id, err }, "result not accepted");
  } else if (err instanceof ApiUnavailableError) {
    log.debug({ jobId: job.id }, "API unavailable while reporting; the lease will expire");
  } else {
    throw err;
  }
}

/** Runs `fn` after every earlier call with the same key has settled; skips it if `signal` aborts first. */
function serialize<T>(
  locks: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const run = (locks.get(key) ?? Promise.resolve()).then(() => {
    signal.throwIfAborted();
    return fn();
  });
  const settled = run.catch(() => {});
  locks.set(key, settled);
  void settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return run;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
