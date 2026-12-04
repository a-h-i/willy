import { truncate } from "@willy/shared";

const MAX_REAL = 3.4e38;
const MAX_ERROR_TEXT = 200;

/** A string well-formed and cut to `max`, else the empty string. */
export const text = (value: unknown, max: number): string =>
  typeof value === "string" ? truncate(value.toWellFormed(), max) : "";

/** The value as an http(s) URL, else null. */
export function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** A finite number within Postgres `real`, else 0. */
export function scoreOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_REAL
    ? value
    : 0;
}

/** Seconds or an HTTP date in a Retry-After header, as the time to retry at. */
export function retryAfterOf(header: string | null): Date | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return new Date(Date.now() + seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : new Date(at);
}

/** A provider's error text without the key, well-formed and cut to 200 characters. */
export function redacted(message: string, key: string): string {
  return truncate(message.replaceAll(key, "[redacted]").toWellFormed(), MAX_ERROR_TEXT);
}
