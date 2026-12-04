import type { Signal } from "@willy/shared";
import { z } from "zod";
import { politeFetch } from "../../net/http";
import { clip, parseTech, type stamper } from "./common";

/** httpx tech names (lower case) mapped to endoflife.date product slugs. */
export const EOL_PRODUCTS: Record<string, string> = {
  nginx: "nginx",
  "apache http server": "apache-http-server",
  php: "php",
  wordpress: "wordpress",
  drupal: "drupal",
  joomla: "joomla",
  jquery: "jquery",
  angularjs: "angularjs",
  "node.js": "nodejs",
  django: "django",
  "ruby on rails": "ruby-on-rails",
  laravel: "laravel",
  "apache tomcat": "tomcat",
  openssl: "openssl",
};

export interface EolRelease {
  name: string;
  isEol: boolean;
  eolFrom: string | null;
}

export type EolLookup = (product: string, signal: AbortSignal) => Promise<EolRelease[] | undefined>;

const ProductFile = z.object({
  result: z.object({
    releases: z.array(
      z.object({
        name: z.string(),
        isEol: z.boolean(),
        eolFrom: z
          .string()
          .nullish()
          .transform((v) => v ?? null),
      }),
    ),
  }),
});

/** The release whose name is the longest that equals the version or is followed in it by a non-digit. */
export function eolCycle(version: string, releases: EolRelease[]): EolRelease | undefined {
  let best: EolRelease | undefined;
  for (const r of releases) {
    if (!version.startsWith(r.name)) continue;
    const next = version[r.name.length];
    if (next !== undefined && /\d/.test(next)) continue;
    if (!best || r.name.length > best.name.length) best = r;
  }
  return best;
}

const FRESH_MS = 24 * 3_600_000;
const DEFAULT_BLOCK_MS = 60_000;
const FAILURE_BACKOFF_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;

interface Cached {
  releases: EolRelease[];
  fetchedAt: number;
  lastModified: string | null;
}

/** Retry-After as milliseconds from `now`: seconds or an HTTP date. */
function retryAfterMs(value: string | null, now: number): number {
  if (!value) return DEFAULT_BLOCK_MS;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : DEFAULT_BLOCK_MS;
}

/** Looks products up on endoflife.date, one request per product a day, keeping the last good answer as the fallback. */
export function createEolLookup(
  opts: { fetch?: typeof fetch; now?: () => number; baseUrl?: string; spacingMs?: number } = {},
): EolLookup {
  const now = opts.now ?? Date.now;
  const baseUrl = opts.baseUrl ?? "https://endoflife.date/api/v1/products/";
  const cache = new Map<string, Cached>();
  const inflight = new Map<string, Promise<EolRelease[] | undefined>>();
  let blockedUntil = 0;
  const retryAt = new Map<string, number>();

  async function refresh(product: string, signal: AbortSignal) {
    const cached = cache.get(product);
    const failed = () => {
      retryAt.set(product, now() + FAILURE_BACKOFF_MS);
      return cached?.releases;
    };
    try {
      const res = await politeFetch(`${baseUrl}${encodeURIComponent(product)}`, {
        signal,
        fetch: opts.fetch,
        spacingMs: opts.spacingMs,
        timeoutMs: TIMEOUT_MS,
        headers: cached?.lastModified ? { "If-Modified-Since": cached.lastModified } : undefined,
      });
      if (res.status === 304 && cached) {
        await res.body?.cancel();
        cached.fetchedAt = now();
        return cached.releases;
      }
      if (res.status === 429) {
        await res.body?.cancel();
        blockedUntil = now() + retryAfterMs(res.headers.get("retry-after"), now());
        return cached?.releases;
      }
      if (!res.ok) {
        await res.body?.cancel();
        return failed();
      }
      const releases = ProductFile.parse(await res.json()).result.releases;
      cache.set(product, {
        releases,
        fetchedAt: now(),
        lastModified: res.headers.get("last-modified"),
      });
      return releases;
    } catch {
      return failed();
    }
  }

  return async (product, signal) => {
    const cached = cache.get(product);
    if (cached && now() - cached.fetchedAt < FRESH_MS) return cached.releases;
    if (now() < blockedUntil || now() < (retryAt.get(product) ?? 0)) return cached?.releases;
    const running = inflight.get(product);
    if (running) return running;
    const request = refresh(product, signal).finally(() => inflight.delete(product));
    inflight.set(product, request);
    return request;
  };
}

export const eolLookup = createEolLookup();

interface Detected {
  host: string;
  url: string;
  tech: string;
  product: string;
  version: string;
}

/** eol_software for each detected product version on `hosts` whose release cycle endoflife.date knows; a failed lookup drops that signal. */
export async function eolSignals(
  hosts: { host: string; url: string; tech: string[] }[],
  lookup: EolLookup,
  stamp: ReturnType<typeof stamper>,
  signal: AbortSignal,
): Promise<Signal[]> {
  const found = new Map<string, Detected>();
  for (const { host, url, tech } of hosts) {
    for (const t of tech) {
      const { name, version } = parseTech(t);
      const product = EOL_PRODUCTS[name.toLowerCase()];
      if (!product || !version) continue;
      const key = `${product}|${host}`;
      if (!found.has(key)) found.set(key, { host, url, tech: t, product, version });
    }
  }
  const signals = await Promise.all(
    [...found.values()].map(async (f): Promise<Signal[]> => {
      const releases = await lookup(f.product, signal).catch(() => undefined);
      const cycle = releases && eolCycle(f.version, releases);
      if (!cycle) return [];
      return [
        {
          type: "eol_software",
          ...stamp(f.url, "medium"),
          evidence: clip(`httpx tech: ${f.tech}`),
          value: {
            host: f.host,
            product: f.product,
            version: f.version,
            cycle: cycle.name,
            isEol: cycle.isEol,
            ...(cycle.isEol && cycle.eolFrom ? { eolFrom: cycle.eolFrom } : {}),
          },
        },
      ];
    }),
  );
  return signals.flat();
}
