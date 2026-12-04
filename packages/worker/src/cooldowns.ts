import type { Capability } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";

export const COOLDOWN_MIN_MS = 60_000;
export const COOLDOWN_MAX_MS = 3_600_000;
export const RETRY_AFTER_MAX_MS = 86_400_000;

export interface CooldownEvent {
  capability: Capability;
  until: Date;
  rejectedKey: boolean;
  /** Set when the capability could not run at all, not when its quota ran out. */
  unavailable?: string;
  /** The provider's reason the quota ran out. */
  reason?: string;
}

export interface CooldownStart {
  retryAfter?: Date;
  rejectedKey?: boolean;
  unavailable?: string;
  reason?: string;
  /** A fixed cooldown length instead of the backoff. */
  forMs?: number;
  /** Cools without an `onStart` event. */
  quiet?: boolean;
}

/** Per-capability cooldowns after a used-up quota or an unavailable capability, held in this process only. */
export interface Cooldowns {
  start(capability: Capability, opts?: CooldownStart): void;
  isCooling(capability: Capability): boolean;
  succeeded(capability: Capability): void;
  until(capability: Capability): Date | null;
}

export function createCooldowns(
  opts: {
    now?: () => number;
    random?: () => number;
    onStart?: (e: CooldownEvent) => void;
    log?: Logger;
  } = {},
): Cooldowns {
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const log = opts.log ?? silentLogger;
  const coolingUntil = new Map<Capability, number>();
  const starts = new Map<Capability, number>();

  const isCooling = (capability: Capability) => {
    const until = coolingUntil.get(capability);
    if (until === undefined) return false;
    if (now() < until) return true;
    coolingUntil.delete(capability);
    log.info({ capability }, "cooldown ended");
    return false;
  };

  const backoffMs = (capability: Capability) => {
    const n = starts.get(capability) ?? 0;
    return Math.min(COOLDOWN_MIN_MS * 2 ** n, COOLDOWN_MAX_MS) * (0.8 + 0.4 * random());
  };

  return {
    isCooling,
    start(
      capability,
      { retryAfter, rejectedKey = false, unavailable, reason, forMs, quiet = false } = {},
    ) {
      if (isCooling(capability)) return;
      const at = now();
      const wait =
        forMs ??
        (retryAfter && retryAfter.getTime() > at
          ? Math.min(retryAfter.getTime() - at, RETRY_AFTER_MAX_MS)
          : backoffMs(capability));
      const until = new Date(at + wait);
      starts.set(capability, (starts.get(capability) ?? 0) + 1);
      coolingUntil.set(capability, until.getTime());
      if (!quiet)
        opts.onStart?.({
          capability,
          until,
          rejectedKey,
          ...(unavailable && { unavailable }),
          ...(reason && { reason }),
        });
      log.info({ capability, until: until.toISOString(), rejectedKey }, "cooldown started");
    },
    succeeded(capability) {
      starts.delete(capability);
      if (coolingUntil.delete(capability)) log.info({ capability }, "cooldown ended");
    },
    until(capability) {
      return isCooling(capability) ? new Date(coolingUntil.get(capability) ?? 0) : null;
    },
  };
}
