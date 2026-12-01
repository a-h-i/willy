import { VERSION } from "@willy/shared";
import { limitHost } from "./rate-limit";

export const USER_AGENT = `willy/${VERSION} (+https://github.com/a-h-i/willy)`;

export interface PoliteFetchOptions {
  signal: AbortSignal;
  headers?: ConstructorParameters<typeof Headers>[0];
  fetch?: typeof fetch;
  spacingMs?: number;
  redirect?: "follow" | "manual" | "error";
  /** Deadline for the whole request, body included; defaults to 60 s. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/** Fetches with the willy User-Agent, at most one request start per second per host, within a deadline. */
export async function politeFetch(url: string, opts: PoliteFetchOptions): Promise<Response> {
  await limitHost(new URL(url).host, opts.signal, opts.spacingMs);
  const headers = new Headers(opts.headers);
  headers.set("User-Agent", USER_AGENT);
  const signal = AbortSignal.any([
    opts.signal,
    AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  ]);
  return (opts.fetch ?? fetch)(url, { headers, signal, redirect: opts.redirect });
}
