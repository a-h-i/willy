const KEY = "willy.leads.lookedAt";

/** The time the old browser-only storage holds, or null when never stored, not a time the API takes, or storage is unavailable. */
export function legacyLookedAt(): string | null {
  try {
    const stored = localStorage.getItem(KEY);
    const at = stored === null ? Number.NaN : Date.parse(stored);
    const year = new Date(at).getUTCFullYear();
    return year >= 1 && year <= 9999 ? new Date(at).toISOString() : null;
  } catch {
    return null;
  }
}

export function clearLegacyLookedAt(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // storage is unavailable; nothing to clear
  }
}

/** True when a lead's state changed after `since`; false without one. */
export function isNewSince(statusAt: string, since: string | null): boolean {
  return since !== null && Date.parse(statusAt) > Date.parse(since);
}
