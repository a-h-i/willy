import { describe, expect, test } from "bun:test";
import type { RobotsEntry, RobotsStoreRequest } from "@willy/shared";
import { RobotsCache, robotsAllows, robotsRetryAt, robotsSitemaps } from "../src/net/robots";
import { RobotsClient } from "../src/net/robots-client";
import { signal } from "./web-fakes";

const API = "http://api.test";
const ORIGIN = "https://loman.example";
const ROBOTS = `${ORIGIN}/robots.txt`;
const HOME = `${ORIGIN}/`;
const T0 = Date.parse("2026-06-01T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

/** An API answering the robots routes from `entries`, recording each store; `down` makes every call fail. */
function fakeApi(entries: Record<string, RobotsEntry> = {}) {
  const stored: RobotsStoreRequest[] = [];
  const state = { down: false, lookups: 0 };
  const doFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (state.down) return new Response("down", { status: 503 });
    if (url.pathname !== "/workers/robots") return new Response("{}", { status: 404 });
    if ((init?.method ?? "GET") === "GET") {
      state.lookups += 1;
      const origin = url.searchParams.get("origin") ?? "";
      return Response.json({ robots: entries[origin] ?? null });
    }
    stored.push(JSON.parse(String(init?.body)) as RobotsStoreRequest);
    return new Response(null, { status: 204 });
  };
  const client = new RobotsClient(API, "token", doFetch as typeof fetch);
  return { client, stored, state };
}

/** A site serving robots.txt from `reply` (and `others` by URL), recording every robots.txt request with its headers. */
function fakeSite(reply: () => Response, others: Record<string, () => Response> = {}) {
  const requests: Headers[] = [];
  const doFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const other = others[url];
    if (other) {
      requests.push(new Headers(init?.headers));
      return other();
    }
    if (url !== ROBOTS) return new Response("not found", { status: 404 });
    requests.push(new Headers(init?.headers));
    await Bun.sleep(1);
    return reply();
  };
  return { fetch: doFetch as typeof fetch, requests };
}

const robotsTxt =
  (body: string, headers: Record<string, string> = {}) =>
  () =>
    new Response(body, { headers: { "content-type": "text/plain", ...headers } });
const status = (code: number) => () => new Response("", { status: code });

const ctxOf = (site: { fetch: typeof fetch }, robots: RobotsCache) => ({
  signal,
  log: () => {},
  fetch: site.fetch,
  spacingMs: 0,
  robots,
});

const STORED: RobotsEntry = {
  rules: [{ allow: false, path: "/private" }],
  sitemaps: [`${ORIGIN}/sitemap.xml`],
  etag: '"v1"',
  revalidateAt: iso(T0 + DAY),
  expiresAt: iso(T0 + 30 * DAY),
};

describe("robots.txt cache", () => {
  test("an entry from the API means no robots.txt fetch", async () => {
    const api = fakeApi({ [ORIGIN]: STORED });
    const site = fakeSite(robotsTxt("User-agent: *\nDisallow: /"));
    const ctx = ctxOf(site, new RobotsCache(api.client, () => T0 + MIN));
    expect(await robotsAllows(HOME, "/private/x", ctx)).toBe(false);
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(true);
    expect(await robotsSitemaps(HOME, ctx)).toEqual([`${ORIGIN}/sitemap.xml`]);
    expect(site.requests).toHaveLength(0);
    expect(api.stored).toEqual([]);
  });

  test("a miss fetches robots.txt and stores it with its validators", async () => {
    const api = fakeApi();
    const site = fakeSite(
      robotsTxt("User-agent: *\nDisallow: /private\nSitemap: https://loman.example/s.xml", {
        etag: '"v2"',
        "last-modified": "Mon, 01 Jun 2026 10:00:00 GMT",
      }),
    );
    const ctx = ctxOf(site, new RobotsCache(api.client, () => T0));
    expect(await robotsAllows(HOME, "/private/x", ctx)).toBe(false);
    expect(site.requests).toHaveLength(1);
    expect(api.stored).toEqual([
      {
        outcome: "read",
        origin: ORIGIN,
        robots: {
          rules: [{ allow: false, path: "/private" }],
          sitemaps: ["https://loman.example/s.xml"],
        },
        etag: '"v2"',
        lastModified: "Mon, 01 Jun 2026 10:00:00 GMT",
      },
    ]);
  });

  test("an API failure falls back to fetching robots.txt", async () => {
    const api = fakeApi({ [ORIGIN]: STORED });
    api.state.down = true;
    const site = fakeSite(robotsTxt("User-agent: *\nDisallow: /"));
    const ctx = ctxOf(site, new RobotsCache(api.client, () => T0));
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(false);
    expect(site.requests).toHaveLength(1);
  });

  test("two jobs for one origin fetch robots.txt once and ask the API once", async () => {
    const api = fakeApi();
    const site = fakeSite(robotsTxt("User-agent: *\nDisallow: /private"));
    const cache = new RobotsCache(api.client, () => T0);
    const [a, b] = await Promise.all([
      robotsAllows(HOME, "/private", ctxOf(site, cache)),
      robotsAllows(HOME, "/private", ctxOf(site, cache)),
    ]);
    expect([a, b]).toEqual([false, false]);
    expect(await robotsAllows(HOME, "/public", ctxOf(site, cache))).toBe(true);
    expect(site.requests).toHaveLength(1);
    expect(api.state.lookups).toBe(1);
  });

  test("a stale entry is revalidated with its ETag; a 304 keeps its rules and renews it", async () => {
    const api = fakeApi({ [ORIGIN]: STORED });
    const site = fakeSite(status(304));
    const ctx = ctxOf(site, new RobotsCache(api.client, () => T0 + 2 * DAY));
    expect(await robotsAllows(HOME, "/private/x", ctx)).toBe(false);
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(true);
    expect(site.requests).toHaveLength(1);
    expect(site.requests[0]?.get("if-none-match")).toBe('"v1"');
    expect(api.stored).toEqual([{ outcome: "not_modified", origin: ORIGIN }]);
  });

  test("a stale entry without an ETag is revalidated with its Last-Modified", async () => {
    const { etag: _, ...rest } = STORED;
    const api = fakeApi({ [ORIGIN]: { ...rest, lastModified: "Mon, 01 Jun 2026 10:00:00 GMT" } });
    const site = fakeSite(status(304));
    const ctx = ctxOf(site, new RobotsCache(api.client, () => T0 + 2 * DAY));
    await robotsAllows(HOME, "/x", ctx);
    expect(site.requests[0]?.get("if-modified-since")).toBe("Mon, 01 Jun 2026 10:00:00 GMT");
  });

  test("a stale entry answered with 200 is replaced", async () => {
    const api = fakeApi({ [ORIGIN]: STORED });
    const site = fakeSite(robotsTxt("User-agent: *\nDisallow: /public", { etag: '"v2"' }));
    const ctx = ctxOf(site, new RobotsCache(api.client, () => T0 + 2 * DAY));
    expect(await robotsAllows(HOME, "/private/x", ctx)).toBe(true);
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(false);
    expect(api.stored).toMatchObject([{ outcome: "read", etag: '"v2"' }]);
  });

  test("unavailable during revalidation keeps the old rules and retries after 5 minutes", async () => {
    const api = fakeApi({ [ORIGIN]: STORED });
    const site = fakeSite(status(503));
    let now = T0 + 2 * DAY;
    const ctx = ctxOf(site, new RobotsCache(api.client, () => now));
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(true);
    expect(await robotsRetryAt(HOME, ctx)).toBeUndefined();
    expect(api.stored).toMatchObject([{ outcome: "unavailable", origin: ORIGIN }]);
    now += 4 * MIN;
    await robotsAllows(HOME, "/public", ctx);
    expect(site.requests).toHaveLength(1);
    now += 2 * MIN;
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(true);
    expect(site.requests).toHaveLength(2);
  });

  test("unavailable with no entry denies and is fetched again after 5 minutes", async () => {
    const api = fakeApi();
    const site = fakeSite(status(503));
    let now = T0;
    const ctx = ctxOf(site, new RobotsCache(api.client, () => now));
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(false);
    expect(await robotsRetryAt(HOME, ctx)).toBeInstanceOf(Date);
    now += 4 * MIN;
    await robotsAllows(HOME, "/public", ctx);
    expect(site.requests).toHaveLength(1);
    now += 2 * MIN;
    await robotsAllows(HOME, "/public", ctx);
    expect(site.requests).toHaveLength(2);
  });

  test("a robots.txt redirecting to another site gives the same rules whatever the job's lead", async () => {
    const site = fakeSite(
      () =>
        new Response(null, {
          status: 301,
          headers: { location: "https://cdn.other.example/r.txt" },
        }),
      { "https://cdn.other.example/r.txt": robotsTxt("User-agent: *\nDisallow: /private") },
    );
    for (const leadSite of [undefined, "loman.example", "unrelated.example"]) {
      const ctx = { ...ctxOf(site, new RobotsCache(null, () => T0)), leadSite };
      expect(await robotsAllows(HOME, "/private", ctx)).toBe(false);
      expect(await robotsAllows(HOME, "/public", ctx)).toBe(true);
    }
  });

  test("past its size cap the cache drops the oldest origin first", async () => {
    const api = fakeApi();
    const site = fakeSite(robotsTxt("User-agent: *\nDisallow: /private"), {
      "https://a.example/robots.txt": robotsTxt(""),
      "https://b.example/robots.txt": robotsTxt(""),
    });
    const ctx = ctxOf(site, new RobotsCache(api.client, () => T0, 2));
    await robotsAllows(HOME, "/x", ctx);
    await robotsAllows("https://a.example/", "/x", ctx);
    await robotsAllows("https://b.example/", "/x", ctx);
    await robotsAllows("https://b.example/", "/x", ctx);
    await robotsAllows("https://a.example/", "/x", ctx);
    expect(site.requests).toHaveLength(3);
    await robotsAllows(HOME, "/x", ctx);
    expect(site.requests).toHaveLength(4);
  });

  test("an entry past its 30 days is not used when robots.txt is unavailable", async () => {
    const api = fakeApi();
    let reply = robotsTxt("User-agent: *\nDisallow: /private");
    const site = fakeSite(() => reply());
    let now = T0;
    const ctx = ctxOf(site, new RobotsCache(api.client, () => now));
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(true);
    api.state.down = true;
    reply = status(503);
    now += 30 * DAY + MIN;
    expect(await robotsAllows(HOME, "/public", ctx)).toBe(false);
    expect(await robotsRetryAt(HOME, ctx)).toBeInstanceOf(Date);
  });
});
