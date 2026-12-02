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

const MAX_REDIRECTS = 20;
const REFUSED_SITES = ["linkedin.com", "x.com", "twitter.com"];
const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"];

/** The refused site the URL's host is or sits under, if any. */
function refusedSite(url: URL): string | undefined {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return REFUSED_SITES.find((site) => host === site || host.endsWith(`.${site}`));
}

/** Fetches with the willy User-Agent, at most one request start per second per host, within one deadline for every hop; drops credentials once a hop changes origin; refuses linkedin.com, x.com and twitter.com as the URL and as any redirect hop. */
export async function politeFetch(url: string, opts: PoliteFetchOptions): Promise<Response> {
  const headers = new Headers(opts.headers);
  headers.set("User-Agent", USER_AGENT);
  const signal = AbortSignal.any([
    opts.signal,
    AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  ]);
  const follow = (opts.redirect ?? "follow") === "follow";
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const refused = refusedSite(current);
    if (refused) throw new Error(`willy does not fetch ${refused}`);
    await limitHost(current.host, opts.signal, opts.spacingMs);
    const res = await (opts.fetch ?? fetch)(current.href, {
      headers,
      signal,
      redirect: follow ? "manual" : opts.redirect,
    });
    const location = follow && res.status >= 300 && res.status < 400 && res.headers.get("location");
    if (!location) return res;
    await res.body?.cancel().catch(() => {});
    const from = current.origin;
    current = new URL(location, current);
    if (current.origin !== from) for (const name of CREDENTIAL_HEADERS) headers.delete(name);
    if (current.protocol !== "http:" && current.protocol !== "https:") {
      throw new Error(`redirect to a ${current.protocol} URL`);
    }
  }
  throw new Error(`more than ${MAX_REDIRECTS} redirects`);
}
