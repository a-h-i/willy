import {
  type ClaimedJob,
  ENGINE_PROTOCOL_VERSION,
  type HttpTool,
  toolCapability,
  type WorkerReport,
} from "@willy/shared/engine";
import { z } from "zod";
import {
  ApiClient,
  ApiUnavailableError,
  LeaseLostError,
  ResultRejectedError,
  SessionGoneError,
  UnauthorizedError,
} from "./client";
import { discoverLlm } from "./connectors/discover";
import type { Connector, ConnectorFactory } from "./connectors/provider";
import { type Cooldowns, createCooldowns } from "./cooldowns";
import { type LaneLimits, type LaneName, laneClaim, planLanes } from "./lanes";
import { type Logger, silentLogger } from "./log";
import { CapabilityUnavailable, QuotaExhausted } from "./quota";
import { cooldownReport, sendReports, startupReports } from "./report";
import { FinalFailure, RetryLater } from "./retry";
import { createSessionHost, type Fatal, wait } from "./session";
import { type HttpToolSecrets, httpTools } from "./steps/http-tool";
import { runStep, type StepEnv } from "./steps/step";
import type { Tool } from "./steps/tool";

export interface HarnessOptions {
  apiUrl: string;
  token: string;
  instance: string;
  buildVersion: string;
  lanes: LaneLimits;
  tools: Tool[];
  connectors: ConnectorFactory[];
  logger?: Logger;
  signal?: AbortSignal;
  /** How long a stop waits for running jobs before aborting and releasing them. */
  stopGraceMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** The harness's clock, in milliseconds. */
  now?: () => number;
  /** How often the connectors' models are discovered again. */
  rediscoverMs?: number;
  /** How long an identify waits for the API before it is retried. */
  identifyTimeoutMs?: number;
  /** When set, the harness also offers the HTTP tools the app defines, with their secrets read here. */
  httpTools?: HttpToolSecrets;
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

const LLM_DISCOVERY_TIMEOUT_MS = 5000;
const REDISCOVER_MS = 60_000;
const MAX_KEPT_LISTINGS = 3;
const PING_JOB = "job:ping";
const HTTP_TOOL_PREFIX = "http.";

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

export async function runHarness(opts: HarnessOptions): Promise<"stopped" | Fatal> {
  for (const { declaration } of opts.tools) {
    if (declaration.name.startsWith(HTTP_TOOL_PREFIX)) {
      throw new Error(
        `tool ${declaration.name}: the http. prefix is kept for the app's HTTP tools`,
      );
    }
  }
  const log = opts.logger ?? silentLogger;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const client = new ApiClient(opts.apiUrl, opts.token, opts.fetch);

  const stop = new AbortController();
  const stopped = new Promise<void>((resolve) =>
    stop.signal.addEventListener("abort", () => resolve()),
  );
  opts.signal?.addEventListener("abort", () => stop.abort());
  if (opts.signal?.aborted) stop.abort();

  let report: (r: WorkerReport) => Promise<void> = async () => {};
  const cooldowns = createCooldowns({
    log,
    now,
    onStart: (e) => void report(cooldownReport(e)),
  });
  const isHidden = hiddenByCooldowns(cooldowns);
  const connectors: Connector[] = opts.connectors.map((factory) => factory({ cooldowns, log }));
  let leftOutKey = "[]";
  /** The app's HTTP tools whose secrets are set, or `current` when they cannot be fetched; warns when the left-out set changes. */
  const discoverHttpTools = async (signal: AbortSignal, current: Tool[]): Promise<Tool[]> => {
    if (!opts.httpTools) return [];
    let defs: HttpTool[];
    let refused: string[];
    try {
      ({ tools: defs, refused } = await client.httpTools(signal));
    } catch (err) {
      log.debug({ err }, "fetching HTTP tools threw");
      log.warn("fetching HTTP tools failed; keeping the current HTTP tools");
      return current;
    }
    const made = httpTools(defs, opts.httpTools, opts.fetch ?? fetch, now);
    const { tools } = made;
    const leftOut = [
      ...made.leftOut,
      ...refused.map((name) => ({ name, needs: "a definition this worker accepts" })),
    ];
    const key = JSON.stringify(leftOut);
    if (key !== leftOutKey && leftOut.length > 0) {
      log.warn(
        { leftOut: leftOut.map((t) => t.name) },
        `HTTP tools not offered: ${leftOut.map((t) => `${t.name} (needs ${t.needs})`).join("; ")}`,
      );
    }
    leftOutKey = key;
    return tools;
  };
  const discover = async (current?: Discovery): Promise<Discovery> => {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(LLM_DISCOVERY_TIMEOUT_MS)]);
    const [llm, http] = await Promise.all([
      discoverLlm(connectors, signal, log),
      discoverHttpTools(signal, current?.httpTools ?? []),
    ]);
    return { ...llm, httpTools: http };
  };
  const toolsOf = (discovery: Discovery) => [...opts.tools, ...discovery.httpTools];
  const planOf = (discovery: Discovery) => {
    const toolLanes = new Map(
      toolsOf(discovery).map((t) => [toolCapability(t.declaration.name), t.declaration.lane]),
    );
    return planLanes(
      [PING_JOB, ...toolLanes.keys(), ...discovery.capabilities],
      opts.lanes,
      toolLanes,
    );
  };
  const toolVersions = (discovery: Discovery) =>
    toolsOf(discovery).map((t) => `${t.declaration.name}@${t.declaration.version}`);

  /** Runs one session on `discovery`'s models and tools until the harness stops, or until rediscovery finds others and the session's jobs have finished. */
  const runSession = async (
    discovery: Discovery,
  ): Promise<"stopped" | Fatal | { next: Discovery }> => {
    const plan = planOf(discovery);
    const offered = new Set(plan.declared);
    const tools = new Map(
      toolsOf(discovery)
        .filter((t) => offered.has(toolCapability(t.declaration.name)))
        .map((t) => [t.declaration.name, t]),
    );

    const env = { tools, offers: discovery.offers, now };
    const running = new Set<Promise<void>>();
    const tracked = new Map<string, Tracked>();
    const drain = new AbortController();
    const ending = AbortSignal.any([stop.signal, drain.signal]);
    const ended = new Promise<void>((resolve) => ending.addEventListener("abort", () => resolve()));
    let next: Discovery | null = null;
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
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        buildVersion: opts.buildVersion,
        instance: opts.instance,
        capabilities: plan.declared,
        lanes: plan.lanes,
        tools: [...tools.values()].map((t) => t.declaration),
      }),
      {
        log,
        sleep,
        now,
        signal: stop.signal,
        identifyTimeoutMs: opts.identifyTimeoutMs,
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
          const fresh = new Set<string>();
          for (const { jobId, leaseToken } of held) {
            if (tracked.has(jobId)) continue;
            if (!strays.has(jobId)) {
              fresh.add(jobId);
              continue;
            }
            log.debug({ jobId }, "releasing a held job this worker is not running");
            void client
              .release(session.id, jobId, leaseToken, STRAY_RELEASE_REASON)
              .catch((err) => onReportError(err, jobId, session.generation));
          }
          strays = fresh;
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
        const ran = await executeJob(t, { env, cooldowns, log });
        const outcome: Outcome =
          cutOff && !ran.ok && "aborted" in ran && ran.aborted
            ? { ok: false, released: STOP_RELEASE_REASON }
            : ran;
        t.settled = true;
        if (fatal) {
          log.debug({ jobId: job.id }, "job dropped; worker stopping");
        } else if (t.lost) {
          log.debug({ jobId: job.id }, "lease lost; dropping job");
        } else if (host.current()?.generation !== t.generation) {
          log.debug({ jobId: job.id }, "session ended; dropping job");
        } else {
          await sendOutcome(client, t, outcome, log, now() - t.claimedAt);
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
    try {
      log.info({ sessionId: host.current()?.id, lanes: plan.lanes }, "worker started");
      for (const { lane, limit, capabilities } of plan.lanes) {
        if (limit === 0) log.info({ lane }, "lane off");
        else if (capabilities.length === 0) log.info({ lane, limit }, "lane has no capabilities");
      }
      await sendReports(sendReport, startupReports(discovery.problems), log, {
        signal: stop.signal,
      });
      report = (r) => sendReports(sendReport, [r], log, { signal: stop.signal });

      /** Claims and runs the jobs of one lane, never more at once than its limit. */
      const claimLoop = async (lane: LaneName, limit: number) => {
        const inLane = new Set<Promise<void>>();
        let backoff = MIN_BACKOFF_MS;
        let seen = 1;
        while (!ending.aborted) {
          const session = host.current();
          if (!session) {
            // Joins the renew in flight: `seen - 1` is older than the renewing generation.
            await Promise.race([host.renew(seen - 1), ended]);
            continue;
          }
          seen = session.generation;
          const free = limit - inLane.size;
          const claim = laneClaim(plan, lane, isHidden);
          if (free <= 0 || claim.want.length === 0) {
            const recheck = free > 0 ? [sleep(COOLING_RECHECK_MS)] : [];
            await Promise.race([...inLane, ended, ...recheck]);
            continue;
          }
          // A drain lets the claim in flight finish so the jobs it leases run here.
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
              log.debug(
                { lane, jobId: job.id, type: job.type, attempt: job.attempt },
                "claimed job",
              );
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
            if (ending.aborted) break;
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
            await Promise.race([sleep(backoff), ended]);
            backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
          }
        }
      };

      /** The models and HTTP tools discovered now, or this session's own when discovery throws. */
      const rediscovered = async (): Promise<Discovery> => {
        try {
          return keepUnreachable(await discover(discovery), discovery, misses);
        } catch (err) {
          log.debug({ err }, "rediscovery threw");
          log.warn(
            { providers: connectors.map((c) => c.name) },
            "rediscovering models failed; keeping the current models",
          );
          return discovery;
        }
      };

      /** Discovers the models and HTTP tools every interval and drains this session when its capabilities or a tool's version change. */
      const rediscover = async () => {
        while (!ending.aborted) {
          await wait(opts.rediscoverMs ?? REDISCOVER_MS, ending);
          if (ending.aborted) return;
          const found = await rediscovered();
          if (ending.aborted) return;
          const declared = planOf(found).declared;
          if (
            sameSet(declared, plan.declared) &&
            sameSet(toolVersions(found), toolVersions(discovery))
          ) {
            continue;
          }
          log.info(
            { sessionId: host.current()?.id, before: plan.declared.length, after: declared.length },
            "capabilities or tools changed; draining the session",
          );
          next = found;
          drain.abort();
        }
      };

      await Promise.all([
        ended,
        rediscover(),
        ...plan.lanes
          .filter((l) => l.limit > 0 && l.capabilities.length > 0)
          .map((l) => claimLoop(l.lane, l.limit)),
      ]);
      const drained = Promise.all(running).then(() => "drained" as const);
      const finished = stop.signal.aborted
        ? "stopping"
        : await Promise.race([drained, stopped.then(() => "stopping" as const)]);
      if (finished === "stopping") {
        const grace = await Promise.race([
          drained,
          defaultSleep(opts.stopGraceMs ?? STOP_GRACE_MS).then(() => "cut" as const),
        ]);
        if (grace === "cut") {
          cutOff = true;
          log.info({ running: tracked.size }, "stop grace over; aborting running jobs");
          for (const t of tracked.values()) t.abort.abort();
          await drained;
        }
      }
      if (fatal) {
        log.error({ outcome: fatal }, "worker refused; stopping");
        return fatal;
      }
      if (stop.signal.aborted || !next) return "stopped";
      return { next };
    } catch (err) {
      stop.abort();
      throw err;
    } finally {
      await host.close();
    }
  };

  const misses = new Map<string, number>();
  let discovery = await discover();
  for (;;) {
    const outcome = await runSession(discovery);
    if (typeof outcome === "string") {
      if (outcome === "stopped") log.info("worker stopped");
      return outcome;
    }
    discovery = outcome.next;
  }
}

type Discovery = Awaited<ReturnType<typeof discoverLlm>> & { httpTools: Tool[] };

/** `found` with the current models of each provider it could not reach, kept for at most `MAX_KEPT_LISTINGS` listings in a row; `misses` counts them. */
function keepUnreachable(
  found: Discovery,
  current: Discovery,
  misses: Map<string, number>,
): Discovery {
  const down = new Set(
    found.problems.filter((p) => p.kind === "llm_unreachable").map((p) => p.provider),
  );
  for (const provider of misses.keys()) if (!down.has(provider)) misses.delete(provider);
  for (const provider of down) misses.set(provider, (misses.get(provider) ?? 0) + 1);
  const kept = [...current.offers].filter(
    ([, offer]) => (misses.get(offer.connector.name) ?? Infinity) <= MAX_KEPT_LISTINGS,
  );
  return {
    ...found,
    capabilities: [...found.capabilities, ...kept.map(([capability]) => capability)],
    offers: new Map([...found.offers, ...kept]),
  };
}

const sameSet = (a: string[], b: string[]) => {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((c) => set.has(c));
};

type Outcome =
  | { ok: true; value: unknown }
  | {
      ok: false;
      error: string;
      errorName?: string;
      retryAt?: Date;
      final?: boolean;
      aborted?: boolean;
    }
  | { ok: false; released: string };

interface JobContext {
  env: StepEnv;
  cooldowns: Cooldowns;
  log: Logger;
}

const PingPayloadSchema = z.object({ message: z.string() });

async function dispatch({ job, abort }: Tracked, { env, log }: JobContext): Promise<unknown> {
  const ctx = { signal: abort.signal, log: (msg: string) => log.debug({ jobId: job.id }, msg) };
  if (job.type === "step") return runStep(job, env, ctx);
  if (job.type === "ping") {
    const ping = PingPayloadSchema.safeParse(job.payload);
    if (!ping.success) throw new FinalFailure("ping payload does not parse");
    return { echoed: ping.data.message, at: new Date().toISOString() };
  }
  throw new Error(`no handler for job type ${job.type}`);
}

async function executeJob(t: Tracked, ctx: JobContext): Promise<Outcome> {
  try {
    return { ok: true, value: await dispatch(t, ctx) };
  } catch (err) {
    if (err instanceof QuotaExhausted) {
      ctx.cooldowns.start(err.capability, err.opts);
      return { ok: false, released: err.message };
    }
    if (err instanceof CapabilityUnavailable) {
      ctx.cooldowns.start(err.capability, { unavailable: err.reason });
      return { ok: false, released: err.message };
    }
    const errorName = err instanceof Error ? err.name : typeof err;
    if (err instanceof RetryLater) {
      return { ok: false, error: err.message, errorName, retryAt: err.retryAt };
    }
    if (err instanceof FinalFailure)
      return { ok: false, error: err.message, errorName, final: true };
    return {
      ok: false,
      error: errorMessage(err),
      errorName,
      aborted: abortedBy(err, t.abort.signal),
    };
  } finally {
    t.abort.abort();
  }
}

/** Whether `err` is the abort of `signal`: its reason, or an AbortError after it fired. */
function abortedBy(err: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  return err === signal.reason || (err instanceof Error && err.name === "AbortError");
}

/** Sends a job's outcome under the session that claimed it. */
async function sendOutcome(
  client: ApiClient,
  t: Tracked,
  outcome: Outcome,
  log: Logger,
  heldMs: number,
) {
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
      {
        jobId: job.id,
        connector: job.connector,
        heldMs,
        errorName: outcome.errorName,
        status: "failed",
        retry: outcome.retryAt !== undefined,
      },
      "job failed",
    );
  }
}

/** Whether a capability is left out of claims: it or a segment prefix of it is cooling. */
function hiddenByCooldowns(cooldowns: Cooldowns): (capability: string) => boolean {
  return (capability) => {
    const segments = capability.split(":");
    for (let i = 1; i <= segments.length; i++) {
      if (cooldowns.isCooling(segments.slice(0, i).join(":"))) return true;
    }
    return false;
  };
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
