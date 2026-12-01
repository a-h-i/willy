import { VERSION } from "@willy/shared";
import { limitHost } from "./rate-limit";

export const USER_AGENT = `willy/${VERSION} (+https://github.com/a-h-i/willy)`;

export interface PoliteFetchOptions {
  signal: AbortSignal;
  headers?: ConstructorParameters<typeof Headers>[0];
  fetch?: typeof fetch;
  spacingMs?: number;
  redirect?: "follow" | "manual" | "error";
}

/** Fetches with the willy User-Agent, at most one request start per second per host. */
export async function politeFetch(url: string, opts: PoliteFetchOptions): Promise<Response> {
  await limitHost(new URL(url).host, opts.signal, opts.spacingMs);
  const headers = new Headers(opts.headers);
  headers.set("User-Agent", USER_AGENT);
  return (opts.fetch ?? fetch)(url, { headers, signal: opts.signal, redirect: opts.redirect });
}
