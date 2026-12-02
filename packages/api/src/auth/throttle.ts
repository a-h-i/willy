const FREE_FAILURES = 5;
const FIRST_LOCK_SECONDS = 30;
const MAX_LOCK_SECONDS = 900;
const MAX_EMAILS = 1_000;

export interface SignInThrottle {
  /** Seconds until the email may try again; 0 when it may now. */
  retryAfterSeconds(email: string, now: Date): number;
  failed(email: string, now: Date): void;
  succeeded(email: string): void;
}

interface Entry {
  failures: number;
  lockedUntil: number;
}

/** Counts failed sign-ins per email in memory and locks an email after five in a row. */
export function signInThrottle({ max = MAX_EMAILS }: { max?: number } = {}): SignInThrottle {
  const entries = new Map<string, Entry>();
  const locked = (e: Entry, now: Date) => e.lockedUntil > now.getTime();

  /** Drops the oldest unlocked entry; false when every entry is locked. */
  const evictOne = (now: Date) => {
    for (const [email, entry] of entries) {
      if (!locked(entry, now)) {
        entries.delete(email);
        return true;
      }
    }
    return false;
  };

  const hasRoom = (now: Date) =>
    entries.size < max || [...entries.values()].some((e) => !locked(e, now));

  return {
    retryAfterSeconds(email, now) {
      const entry = entries.get(email);
      if (!entry) return hasRoom(now) ? 0 : FIRST_LOCK_SECONDS;
      return Math.max(0, Math.ceil((entry.lockedUntil - now.getTime()) / 1000));
    },

    failed(email, now) {
      const entry = entries.get(email) ?? { failures: 0, lockedUntil: 0 };
      entries.delete(email);
      if (entries.size >= max && !evictOne(now)) return;
      entry.failures++;
      const over = entry.failures - FREE_FAILURES;
      if (over >= 0) {
        const seconds = Math.min(FIRST_LOCK_SECONDS * 2 ** over, MAX_LOCK_SECONDS);
        entry.lockedUntil = now.getTime() + seconds * 1000;
      }
      entries.set(email, entry);
    },

    succeeded(email) {
      entries.delete(email);
    },
  };
}
