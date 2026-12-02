const KEY = "willy.leads.lookedAt";

/** The time the Leads page was last left, or null when never stored, not a time the API takes, or storage is unavailable. */
export function readLookedAt(): string | null {
  try {
    const stored = localStorage.getItem(KEY);
    const at = stored === null ? Number.NaN : Date.parse(stored);
    const year = new Date(at).getUTCFullYear();
    return year >= 1 && year <= 9999 ? new Date(at).toISOString() : null;
  } catch {
    return null;
  }
}

export function writeLookedAt(iso: string): void {
  try {
    localStorage.setItem(KEY, iso);
  } catch {
    // storage is unavailable; nothing is marked new next time
  }
}

/** True when a lead's state changed after `since`; false without one. */
export function isNewSince(statusAt: string, since: string | null): boolean {
  return since !== null && Date.parse(statusAt) > Date.parse(since);
}
