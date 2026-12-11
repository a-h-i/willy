import type { HeldLease, IdentifyRequest, IdentifyResponse } from "@willy/shared/engine";
import {
  type ApiClient,
  ApiUnavailableError,
  SessionGoneError,
  UnauthorizedError,
  UnsupportedVersionError,
} from "./client";
import type { Logger } from "./log";

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const HEARTBEAT_RETRY_MS = 5000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 5000;
const IDENTIFY_TIMEOUT_MS = 10_000;

export type Fatal = "unauthorized" | "unsupported_version" | "rejected";

export interface SessionHost {
  current(): { id: string; generation: number } | null;
  /** Opens a session unless one newer than `generation` exists; concurrent callers share one identify. */
  renew(generation: number): Promise<void>;
  close(): Promise<void>;
}

export interface SessionHooks {
  /** The leases a heartbeat sent at `sentAt` (local clock) reported held by the current session. */
  onHeld(held: HeldLease[], sentAt: number): void;
  /** The current session is gone; called before identifying again. */
  onGone(): void;
  /** The token, protocol version or identify was refused while renewing or heartbeating. */
  onFatal(outcome: Fatal): void;
  log: Logger;
  sleep(ms: number): Promise<void>;
  signal: AbortSignal;
  now?: () => number;
  identifyTimeoutMs?: number;
}

/** Resolves after `ms` or as soon as `signal` aborts. */
export const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

/** Holds the worker's session: identifies, heartbeats on its own clock, and identifies again when the session is gone. */
export function createSessionHost(
  client: ApiClient,
  identify: () => IdentifyRequest,
  hooks: SessionHooks,
): SessionHost & { start(): Promise<"ok" | Fatal | "stopped"> } {
  const { log, signal } = hooks;
  const now = hooks.now ?? Date.now;
  let generation = 0;
  let sessionId: string | null = null;
  let renewing: Promise<void> | null = null;
  let beats = new AbortController();
  let closed = false;

  const stopped = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

  const open = async (): Promise<{ res: IdentifyResponse; sentAt: number } | Fatal | "stopped"> => {
    let backoff = MIN_BACKOFF_MS;
    while (!signal.aborted && !closed) {
      const sentAt = now();
      try {
        const timeoutMs = hooks.identifyTimeoutMs ?? IDENTIFY_TIMEOUT_MS;
        return { res: await client.identify(identify(), signal, timeoutMs), sentAt };
      } catch (err) {
        if (err instanceof UnauthorizedError) return "unauthorized";
        if (err instanceof UnsupportedVersionError) return "unsupported_version";
        if (signal.aborted) break;
        if (!(err instanceof ApiUnavailableError)) {
          log.error({ err }, "identify refused; stopping");
          return "rejected";
        }
        log.error({ err, retryInMs: backoff }, "identify failed");
        await Promise.race([hooks.sleep(backoff), stopped]);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
    return "stopped";
  };

  const heartbeat = async (gen: number, id: string, opened: IdentifyResponse, sentAt: number) => {
    const ctl = new AbortController();
    beats = ctl;
    let deadline = sentAt + opened.leaseSeconds * 1000;
    let interval = opened.heartbeatSeconds * 1000;
    let delay = interval;
    for (;;) {
      await wait(Math.max(0, Math.min(delay, deadline - now())), ctl.signal);
      if (ctl.signal.aborted) return;
      if (now() >= deadline) {
        log.debug({ sessionId: id }, "no heartbeat succeeded before the session's deadline");
        void renew(gen);
        return;
      }
      const beatAt = now();
      try {
        const res = await client.heartbeat(
          id,
          Math.max(1, Math.min(HEARTBEAT_TIMEOUT_MS, deadline - beatAt)),
        );
        if (ctl.signal.aborted) return;
        deadline = beatAt + res.leaseSeconds * 1000;
        interval = res.heartbeatSeconds * 1000;
        delay = interval;
        log.debug({ sessionId: id, held: res.held.length }, "heartbeat");
        hooks.onHeld(res.held, beatAt);
      } catch (err) {
        if (ctl.signal.aborted) return;
        if (err instanceof SessionGoneError) {
          void renew(gen);
          return;
        }
        if (err instanceof UnauthorizedError) {
          fatal("unauthorized");
          return;
        }
        log.debug({ err, sessionId: id }, "heartbeat failed");
        delay = HEARTBEAT_RETRY_MS;
      }
    }
  };

  const fatal = (outcome: Fatal) => {
    closed = true;
    beats.abort();
    sessionId = null;
    hooks.onFatal(outcome);
  };

  const begin = (opened: { res: IdentifyResponse; sentAt: number }) => {
    sessionId = opened.res.sessionId;
    void heartbeat(generation, sessionId, opened.res, opened.sentAt);
  };

  const closeQuietly = async (id: string) => {
    try {
      await client.close(id, CLOSE_TIMEOUT_MS);
    } catch (err) {
      log.debug({ err, sessionId: id }, "closing the session failed");
    }
  };

  const renew = (gen: number): Promise<void> => {
    if (gen < generation || closed) return renewing ?? Promise.resolve();
    renewing = (async () => {
      const old = sessionId;
      generation++;
      sessionId = null;
      beats.abort();
      hooks.onGone();
      const opened = await open();
      if (opened === "stopped") return;
      if (typeof opened === "string") return fatal(opened);
      if (closed) return closeQuietly(opened.res.sessionId);
      begin(opened);
      log.info({ oldSessionId: old, sessionId }, "worker session lost; identified again");
    })().finally(() => {
      renewing = null;
    });
    return renewing;
  };

  return {
    current: () => (sessionId === null ? null : { id: sessionId, generation }),
    renew,
    async start() {
      const opened = await open();
      if (typeof opened === "string") {
        closed = true;
        return opened;
      }
      generation = 1;
      begin(opened);
      return "ok";
    },
    async close() {
      closed = true;
      await renewing;
      const id = sessionId;
      beats.abort();
      sessionId = null;
      if (id !== null) await closeQuietly(id);
    },
  };
}
