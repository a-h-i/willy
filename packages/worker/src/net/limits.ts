import type { Capability } from "@willy/shared";
import { QuotaExhausted } from "../quota";

export interface Limiter {
  /** Waits for the next start the per-minute limit allows; throws `QuotaExhausted` once the day's starts are used. */
  acquire(signal: AbortSignal): Promise<void>;
}

/** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
export const abortableWait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** The coming local midnight after `now`. */
export function nextLocalMidnight(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
}

/** The coming 00:00 UTC after `now`. */
export function nextMidnightUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

const PACIFIC = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});

/** Pacific wall-clock time minus UTC at the instant, in ms. */
function pacificOffsetMs(at: Date): number {
  const p = Object.fromEntries(PACIFIC.formatToParts(at).map((x) => [x.type, Number(x.value)]));
  const wall = Date.UTC(p.year ?? 0, (p.month ?? 1) - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/** The coming midnight in Los Angeles after `now`, when Google's daily quotas reset. */
export function nextMidnightPacific(now: Date): Date {
  const offset = pacificOffsetMs(now);
  const local = new Date(now.getTime() + offset);
  const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1);
  const guess = new Date(wall - offset);
  return new Date(wall - pacificOffsetMs(guess));
}

/** A provider's local limits in this process: starts spaced `60 000 / rpm` ms apart and at most `rpd` starts until `resetAt`. */
export function createLimiter(opts: {
  capability: Capability;
  rpm: number | null;
  rpd: number | null;
  resetAt: (now: Date) => Date;
  now?: () => Date;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Limiter {
  const now = opts.now ?? (() => new Date());
  const wait = opts.wait ?? abortableWait;
  const spacingMs = opts.rpm === null ? 0 : 60_000 / opts.rpm;
  let nextStart = 0;
  let dayEnds: Date | null = null;
  let started = 0;

  return {
    async acquire(signal) {
      signal.throwIfAborted();
      const at = now();
      if (opts.rpd !== null) {
        if (dayEnds === null || at >= dayEnds) {
          dayEnds = opts.resetAt(at);
          started = 0;
        }
        if (started >= opts.rpd) {
          throw new QuotaExhausted(opts.capability, { retryAfter: dayEnds });
        }
        started++;
      }
      if (spacingMs === 0) return;
      const slot = Math.max(at.getTime(), nextStart);
      nextStart = slot + spacingMs;
      if (slot > at.getTime()) await wait(slot - at.getTime(), signal);
    },
  };
}
