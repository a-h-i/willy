import { type ClaimedJob, jobDefinition } from "@willy/shared";
import {
  ApiClient,
  ApiUnavailableError,
  LeaseLostError,
  ResultRejectedError,
  UnauthorizedError,
} from "./client";
import type { WorkerConfig } from "./config";
import { handlers as defaultHandlers, type Handlers } from "./handlers";

export interface Logger {
  error(msg: string): void;
  info(msg: string): void;
  debug(msg: string): void;
}

export interface RunOptions {
  handlers?: Handlers;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
  extraCapabilities?: string[];
}

const CLAIM_WAIT_SECONDS = 25;
const MAX_ERROR_LENGTH = 2000;
const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

export const consoleLogger: Logger = {
  error: (msg) => console.error(`[willy-worker] ${msg}`),
  info: (msg) => console.log(`[willy-worker] ${msg}`),
  debug: (msg) => {
    if (process.env.WILLY_LOG_LEVEL === "debug") console.log(`[willy-worker] ${msg}`);
  },
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runWorker(
  config: WorkerConfig,
  opts: RunOptions = {},
): Promise<"stopped" | "unauthorized"> {
  const handlers = opts.handlers ?? defaultHandlers;
  const log = opts.logger ?? consoleLogger;
  const sleep = opts.sleep ?? defaultSleep;
  const client = new ApiClient(config.apiUrl, config.token, opts.fetch);
  const capabilities = [
    ...new Set([
      ...config.capabilities,
      ...(opts.extraCapabilities ?? []),
      ...Object.keys(handlers).map((t) => `job:${t}`),
    ]),
  ];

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
    try {
      await executeJob(client, job, {
        handlers,
        log,
        revoked: revoked.signal,
        onUnauthorized,
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) onUnauthorized();
      else log.error(`job ${job.id} reporting failed: ${errorMessage(err)}`);
    }
  };

  log.info(`started, offering ${capabilities.join(", ")}`);
  while (!stop.signal.aborted) {
    const free = config.concurrency - running.size;
    if (free <= 0) {
      await Promise.race([...running, stopped]);
      continue;
    }
    try {
      const claimed = await client.claim(capabilities, free, CLAIM_WAIT_SECONDS, stop.signal);
      backoff = MIN_BACKOFF_MS;
      for (const job of claimed) {
        log.debug(`claimed ${job.type} job ${job.id} (attempt ${job.attempt})`);
        const p = runJob(job).finally(() => running.delete(p));
        running.add(p);
      }
    } catch (err) {
      if (stop.signal.aborted) break;
      if (err instanceof UnauthorizedError) {
        onUnauthorized();
        break;
      }
      log.error(`claim failed: ${errorMessage(err)}; retrying in ${backoff} ms`);
      await Promise.race([sleep(backoff), stopped]);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }
  await Promise.all(running);
  if (revoked.signal.aborted) {
    log.error("worker token rejected; stopping");
    return "unauthorized";
  }
  log.info("stopped");
  return "stopped";
}

interface JobContext {
  handlers: Handlers;
  log: Logger;
  revoked: AbortSignal;
  onUnauthorized: () => void;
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
        log.debug(`job ${job.id} lease expired locally`);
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
      log.debug(`heartbeat for job ${job.id}`);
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
        log.debug(`heartbeat for job ${job.id} failed: ${errorMessage(err)}`);
      }
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs >= 1000) scheduleBeat(Math.min((leaseSeconds * 1000) / 12, remainingMs));
  };
  setDeadline(deadline);
  scheduleBeat((leaseSeconds * 1000) / 3);

  let outcome: { ok: true; value: unknown } | { ok: false; error: string };
  try {
    const value = await handler(job.payload, {
      signal: abort.signal,
      log: (msg) => log.debug(`job ${job.id}: ${msg}`),
    });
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
    log.debug(`job ${job.id} dropped; worker token rejected`);
    return;
  }
  if (leaseLost) {
    log.debug(`job ${job.id} lease lost; dropping`);
    return;
  }
  if (outcome.ok) await reportResult(client, job, outcome.value, log);
  else await reportFail(client, job, outcome.error, log);
}

async function reportResult(client: ApiClient, job: ClaimedJob, value: unknown, log: Logger) {
  try {
    await client.result(job.id, job.leaseToken, value);
    log.debug(`job ${job.id} done`);
  } catch (err) {
    swallowReportError(err, job, log);
  }
}

async function reportFail(client: ApiClient, job: ClaimedJob, error: string, log: Logger) {
  try {
    await client.fail(job.id, job.leaseToken, error.slice(0, MAX_ERROR_LENGTH));
    log.debug(`job ${job.id} failed: ${error}`);
  } catch (err) {
    swallowReportError(err, job, log);
  }
}

/** Lost leases, rejected results and an unreachable API end the attempt without stopping the worker. */
function swallowReportError(err: unknown, job: ClaimedJob, log: Logger) {
  if (err instanceof UnauthorizedError) throw err;
  if (err instanceof LeaseLostError || err instanceof ResultRejectedError) {
    log.debug(`job ${job.id}: ${errorMessage(err)}`);
  } else if (err instanceof ApiUnavailableError) {
    log.debug(`job ${job.id}: API unavailable while reporting; the lease will expire`);
  } else {
    throw err;
  }
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
