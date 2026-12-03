export type RateLimiter = ReturnType<typeof rateLimiter>;

/** An in-memory fixed-window limit of `limit` takes per token per `windowMs`. */
export function rateLimiter(limit = 120, windowMs = 60_000) {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    limit,
    windowMs,
    take(tokenId: string, now: number): { ok: true } | { ok: false; retryAfterSeconds: number } {
      const current = windows.get(tokenId);
      if (!current || now >= current.start + windowMs) {
        windows.set(tokenId, { start: now, count: 1 });
        return { ok: true };
      }
      if (current.count < limit) {
        current.count += 1;
        return { ok: true };
      }
      return { ok: false, retryAfterSeconds: Math.ceil((current.start + windowMs - now) / 1000) };
    },
  };
}
