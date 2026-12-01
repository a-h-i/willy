/** "5m ago", "2h ago", "3d ago". */
export function relativeTime(iso: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

/** True for absolute http(s) URLs, the only ones rendered as links. */
export const isHttpUrl = (url: string) => /^https?:\/\//i.test(url);

/** A number with at most two decimals, trailing zeros dropped. */
export const twoDecimals = (n: number) => String(Math.round(n * 100) / 100);
