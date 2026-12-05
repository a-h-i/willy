import {
  type BasePrompt,
  type Capability,
  type ClaimedJob,
  jobDefinition,
  WORKER_PROTOCOL_VERSION,
  type WorkerReport,
} from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import {
  ApiClient,
  ApiUnavailableError,
  LeaseLostError,
  ResultRejectedError,
  SessionGoneError,
  UnauthorizedError,
} from "./client";
import type { WorkerConfig } from "./config";
import { type Cooldowns, createCooldowns } from "./cooldowns";
import { handlers as defaultHandlers, type Handlers } from "./handlers";
import { type LaneName, laneClaim, planLanes } from "./lanes";
import { RobotsCache } from "./net/robots";
import { CapabilityUnavailable, QuotaExhausted } from "./quota";
import { sendReports } from "./report";
import { FinalFailure, RetryLater } from "./retry";
import { createSessionHost, type Fatal } from "./session";

export interface RunOptions {
  handlers?: Handlers;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  /** The worker's clock, in milliseconds. */
  now?: () => number;
  logger?: Logger;
  extraCapabilities?: string[];
  /** Base prompts sent when identifying. */
  prompts?: BasePrompt[];
  /** Capabilities left out of claims while their quota cools. */
  cooldowns?: Cooldowns;
  /** Reports sent once the first session is open. */
  startupReports?: WorkerReport[];
  /** Receives a sender of reports under the current session. */
  bindReport?(send: (report: WorkerReport) => Promise<void>): void;
  instance?: string;
  buildVersion?: string;
  /** How long a stop waits for running jobs before aborting and releasing them. */
  stopGraceMs?: number;
}

const CLAIM_WAIT_SECONDS = 25;
const MAX_CLAIM = 100;
const MAX_ERROR_LENGTH = 2000;
const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const COOLING_RECHECK_MS = 1000;
const MAX_RELEASE_REASON_LENGTH = 200;
const STRAY_RELEASE_REASON = "not running on this worker";
const STOP_GRACE_MS = 30_000;
const STOP_RELEASE_REASON = "worker stopping";

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A claimed job from its claim until its outcome is reported or dropped. */
interface Tracked {
  job: ClaimedJob;
  sessionId: string;
  generation: number;
  claimedAt: number;
  abort: AbortController;
  lost: boolean;
  settled: boolean;
}

export async function runWorker(
  config: WorkerConfig,
  opts: RunOptions = {},
): Promise<"stopped" | Fatal> {
  const handlers = opts.handlers ?? defaultHandlers;
  const log = opts.logger ?? silentLogger;
  const cooldowns = opts.cooldowns ?? createCooldowns({ log });
  const isHidden = hiddenByCooldowns(cooldowns);
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const client = new ApiClient(config.apiUrl, config.token, opts.fetch);
  const robots = new RobotsCache(client, now);
  const capabilities = [
    ...new Set([
      ...config.capabilities,
      ...(opts.extraCapabilities ?? []),
      ...Object.keys(handlers).map((t) => `job:${t}`),
    ]),
  ];
  const plan = planLanes(capabilities, config.lanes);

  const stop = new AbortController();
  const stopped = new Promise<void>((resolve) =>
    stop.signal.addEventListener("abort", () => resolve()),
  );
  opts.signal?.addEventListener("abort", () => stop.abort());
  if (opts.signal?.aborted) stop.abort();

  const running = new Set<Promise<void>>();
  const tracked = new Map<string, Tracked>();
  let claims = new AbortController();
  let strays = new Set<string>();
  let fatal: Fatal | null = null;
  let cutOff = false;
  const onFatal = (outcome: Fatal) => {
    fatal ??= outcome;
    for (const t of tracked.values()) t.abort.abort();
    claims.abort();
    stop.abort();
  };

  const host = createSessionHost(
    client,
    () => ({
      protocolVersion: WORKER_PROTOCOL_VERSION,
      buildVersion: opts.buildVersion ?? "dev",
      instance: opts.instance ?? "worker",
      capabilities: plan.declared,
      lanes: plan.lanes,
      prompts: opts.prompts ?? [],
    }),
    {
      log,
      sleep,
      now,
      signal: stop.signal,
      onFatal,
      onGone: () => {
        for (const t of tracked.values()) t.abort.abort();
        claims.abort();
        claims = new AbortController();
        strays = new Set();
      },
      onHeld: (held, sentAt) => {
        const session = host.current();
        if (!session) return;
        const ids = new Set(held.map((h) => h.jobId));
        for (const t of tracked.values()) {
          if (t.generation !== session.generation || t.settled || ids.has(t.job.id)) continue;
          if (t.claimedAt >= sentAt) continue;
          log.debug({ jobId: t.job.id }, "lease lost");
          t.lost = true;
          t.abort.abort();
        }
        const next = new Set<string>();
        for (const { jobId, leaseToken } of held) {
          if (tracked.has(jobId)) continue;
          if (!strays.has(jobId)) {
            next.add(jobId);
            continue;
          }
          log.debug({ jobId }, "releasing a held job this worker is not running");
          void client
            .release(session.id, jobId, leaseToken, STRAY_RELEASE_REASON)
            .catch((err) => onReportError(err, jobId, session.generation));
        }
        strays = next;
      },
    },
  );

  const onReportError = (err: unknown, jobId: string, generation: number) => {
    if (err instanceof UnauthorizedError) onFatal("unauthorized");
    else if (err instanceof SessionGoneError) void host.renew(generation);
    else if (err instanceof LeaseLostError || err instanceof ResultRejectedError) {
      log.debug({ jobId, err }, "result not accepted");
    } else if (err instanceof ApiUnavailableError) {
      log.debug({ jobId }, "API unavailable while reporting; the lease will expire");
    } else {
      log.error({ err, jobId }, "reporting a job result failed");
    }
  };

  const sendReport = async (report: WorkerReport, signal: AbortSignal) => {
    const session = host.current();
    if (!session) return;
    await client.report(session.id, report, signal);
  };

  const runJob = async (t: Tracked) => {
    const { job } = t;
    try {
      const ran = await executeJob(t, { handlers, cooldowns, log, robots });
      const outcome: Outcome = cutOff ? { ok: false, released: STOP_RELEASE_REASON } : ran;
      t.settled = true;
      if (fatal) {
        log.debug({ jobId: job.id }, "job dropped; worker stopping");
      } else if (t.lost) {
        log.debug({ jobId: job.id }, "lease lost; dropping job");
      } else if (host.current()?.generation !== t.generation) {
        log.debug({ jobId: job.id }, "session ended; dropping job");
      } else {
        await report(client, t, outcome, log);
      }
    } catch (err) {
      onReportError(err, job.id, t.generation);
    } finally {
      tracked.delete(job.id);
    }
  };

  const opened = await host.start();
  if (opened !== "ok") {
    if (opened !== "stopped") log.error({ outcome: opened }, "worker refused; stopping");
    return opened;
  }
  log.info({ sessionId: host.current()?.id, lanes: plan.lanes }, "worker started");
  for (const { lane, limit, capabilities } of plan.lanes) {
    if (limit === 0) log.info({ lane }, "lane off");
    else if (capabilities.length === 0) log.info({ lane, limit }, "lane has no capabilities");
  }
  await sendReports(sendReport, opts.startupReports ?? [], log, { signal: stop.signal });
  opts.bindReport?.((r) => sendReports(sendReport, [r], log, { signal: stop.signal }));

  /** Claims and runs the jobs of one lane, never more at once than its limit. */
  const claimLoop = async (lane: LaneName, limit: number) => {
    const inLane = new Set<Promise<void>>();
    let backoff = MIN_BACKOFF_MS;
    let seen = 1;
    while (!stop.signal.aborted) {
      const session = host.current();
      if (!session) {
        // Joins the renew in flight: `seen - 1` is older than the renewing generation.
        await Promise.race([host.renew(seen - 1), stopped]);
        continue;
      }
      seen = session.generation;
      const free = limit - inLane.size;
      const claim = laneClaim(plan, lane, isHidden);
      if (free <= 0 || claim.want.length === 0) {
        const recheck = free > 0 ? [sleep(COOLING_RECHECK_MS)] : [];
        await Promise.race([...inLane, stopped, ...recheck]);
        continue;
      }
      const signal = AbortSignal.any([stop.signal, claims.signal]);
      try {
        const claimed = await client.claim(
          session.id,
          { ...claim, max: Math.min(free, MAX_CLAIM), waitSeconds: CLAIM_WAIT_SECONDS },
          signal,
        );
        backoff = MIN_BACKOFF_MS;
        const claimedAt = now();
        if (host.current()?.generation !== session.generation) {
          log.debug({ lane, leased: claimed.length }, "claim answered after the session ended");
          continue;
        }
        for (const job of claimed) {
          log.debug({ lane, jobId: job.id, type: job.type, attempt: job.attempt }, "claimed job");
          const t: Tracked = {
            job,
            sessionId: session.id,
            generation: session.generation,
            claimedAt,
            abort: new AbortController(),
            lost: false,
            settled: false,
          };
          tracked.set(job.id, t);
          const p = runJob(t).finally(() => {
            inLane.delete(p);
            running.delete(p);
          });
          inLane.add(p);
          running.add(p);
        }
      } catch (err) {
        if (stop.signal.aborted) break;
        if (signal.aborted) continue;
        if (err instanceof UnauthorizedError) {
          onFatal("unauthorized");
          break;
        }
        if (err instanceof SessionGoneError) {
          await host.renew(session.generation);
          continue;
        }
        log.error({ err, lane, retryInMs: backoff }, "claim failed");
        await Promise.race([sleep(backoff), stopped]);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  };

  await Promise.all([
    stopped,
    ...plan.lanes
      .filter((l) => l.limit > 0 && l.capabilities.length > 0)
      .map((l) => claimLoop(l.lane, l.limit)),
  ]);
  const drained = Promise.all(running);
  const grace = await Promise.race([
    drained.then(() => "drained" as const),
    Bun.sleep(opts.stopGraceMs ?? STOP_GRACE_MS).then(() => "cut" as const),
  ]);
  if (grace === "cut") {
    cutOff = true;
    log.info({ running: tracked.size }, "stop grace over; releasing running jobs");
    for (const t of tracked.values()) t.abort.abort();
    await drained;
  }
  if (fatal) {
    log.error({ outcome: fatal }, "worker refused; stopping");
    return fatal;
  }
  await host.close();
  log.info("worker stopped");
  return "stopped";
}

type Outcome =
  | { ok: true; value: unknown }
  | { ok: false; error: string; retryAt?: Date; final?: boolean }
  | { ok: false; released: string };

interface JobContext {
  handlers: Handlers;
  cooldowns: Cooldowns;
  log: Logger;
  robots: RobotsCache;
}

async function executeJob({ job, abort }: Tracked, ctx: JobContext): Promise<Outcome> {
  const { handlers, log } = ctx;
  const handler = jobDefinition(job.type) && handlers[job.type as keyof Handlers];
  if (!handler) return { ok: false, error: `no handler for job type ${job.type}` };
  try {
    const value = await handler(job.payload, {
      signal: abort.signal,
      log: (msg) => log.debug({ jobId: job.id }, msg),
      llm: job.llm,
      robots: ctx.robots,
    });
    return { ok: true, value };
  } catch (err) {
    if (err instanceof QuotaExhausted) {
      ctx.cooldowns.start(err.capability, err.opts);
      return { ok: false, released: err.message };
    }
    if (err instanceof CapabilityUnavailable) {
      ctx.cooldowns.start(err.capability, { unavailable: err.reason });
      return { ok: false, released: err.message };
    }
    if (err instanceof RetryLater) return { ok: false, error: err.message, retryAt: err.retryAt };
    if (err instanceof FinalFailure) return { ok: false, error: err.message, final: true };
    return { ok: false, error: errorMessage(err) };
  } finally {
    abort.abort();
  }
}

/** Sends a job's outcome under the session that claimed it. */
async function report(client: ApiClient, t: Tracked, outcome: Outcome, log: Logger) {
  const { job, sessionId } = t;
  if (outcome.ok) {
    await client.complete(sessionId, job.id, job.leaseToken, outcome.value);
    log.debug({ jobId: job.id }, "job done");
  } else if ("released" in outcome) {
    const reason = outcome.released.slice(0, MAX_RELEASE_REASON_LENGTH);
    await client.release(sessionId, job.id, job.leaseToken, reason);
    log.debug({ jobId: job.id, status: "released" }, "job released");
  } else {
    const error = outcome.error.slice(0, MAX_ERROR_LENGTH);
    await client.fail(sessionId, job.id, job.leaseToken, error, {
      retryAt: outcome.retryAt,
      final: outcome.final,
    });
    log.debug(
      { jobId: job.id, status: "failed", retry: outcome.retryAt !== undefined },
      "job failed",
    );
  }
}

/** Whether a capability is left out of claims: it or a segment prefix of it is cooling. */
function hiddenByCooldowns(cooldowns: Cooldowns): (capability: Capability) => boolean {
  return (capability) => {
    const segments = capability.split(":");
    for (let i = 1; i <= segments.length; i++) {
      if (cooldowns.isCooling(segments.slice(0, i).join(":"))) return true;
    }
    return false;
  };
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
