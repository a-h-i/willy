import { afterEach, describe, expect, test } from "bun:test";
import { createEolLookup, type EolRelease, eolCycle } from "../src/plugins/enrich/eol";

const rel = (name: string, isEol = false, eolFrom: string | null = null): EolRelease => ({
  name,
  isEol,
  eolFrom,
});
const signal = new AbortController().signal;
const HOUR = 3_600_000;

describe("eolCycle", () => {
  test("the cycle is the longest release name that prefixes the version", () => {
    const releases = [rel("1.24"), rel("1.2"), rel("1")];
    expect(eolCycle("1.24.0", releases)?.name).toBe("1.24");
    expect(eolCycle("1.2.9", releases)?.name).toBe("1.2");
  });

  test("a letter suffix still matches its cycle", () => {
    expect(eolCycle("1.0.2k", [rel("1.0.2"), rel("1.1.1")])?.name).toBe("1.0.2");
  });

  test("no matching release gives none", () => {
    expect(eolCycle("9.0", [rel("1.24"), rel("1.2")])).toBeUndefined();
  });
});

type Reply = { status?: number; headers?: Record<string, string>; releases?: EolRelease[] };

/** A local endoflife.date answering each request from `reply`, recording the requests. */
function fakeApi(reply: (n: number) => Reply) {
  const requests: { path: string; ifModifiedSince: string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push({
        path: new URL(req.url).pathname,
        ifModifiedSince: req.headers.get("if-modified-since"),
      });
      const r = reply(requests.length);
      const body = r.releases ? JSON.stringify({ result: { releases: r.releases } }) : "";
      return new Response(r.status === 304 ? null : body, {
        status: r.status ?? 200,
        headers: r.headers,
      });
    },
  });
  return { requests, baseUrl: `http://127.0.0.1:${server.port}/api/v1/products/`, server };
}

describe("createEolLookup", () => {
  let api: ReturnType<typeof fakeApi> | undefined;
  afterEach(() => api?.server.stop(true));
  const releases = [rel("1.24", true, "2024-04-23")];
  const lookupAt = (clock: { t: number }) =>
    createEolLookup({ baseUrl: api?.baseUrl, now: () => clock.t, spacingMs: 0 });

  test("a product is fetched once a day", async () => {
    api = fakeApi(() => ({ releases }));
    const clock = { t: 1_000_000 };
    const lookup = lookupAt(clock);
    expect(await lookup("nginx", signal)).toEqual(releases);
    clock.t += 23 * HOUR;
    expect(await lookup("nginx", signal)).toEqual(releases);
    expect(api.requests).toEqual([{ path: "/api/v1/products/nginx", ifModifiedSince: null }]);
  });

  test("after a day it revalidates and a 304 keeps the releases", async () => {
    const modified = "Wed, 01 Jan 2025 00:00:00 GMT";
    api = fakeApi((n) =>
      n === 1 ? { releases, headers: { "Last-Modified": modified } } : { status: 304 },
    );
    const clock = { t: 1_000_000 };
    const lookup = lookupAt(clock);
    await lookup("nginx", signal);
    clock.t += 25 * HOUR;
    expect(await lookup("nginx", signal)).toEqual(releases);
    expect(api.requests[1]?.ifModifiedSince).toBe(modified);
    clock.t += HOUR;
    await lookup("nginx", signal);
    expect(api.requests).toHaveLength(2);
  });

  test("a failed revalidation keeps the last releases", async () => {
    api = fakeApi((n) => (n === 1 ? { releases } : { status: 500 }));
    const clock = { t: 1_000_000 };
    const lookup = lookupAt(clock);
    await lookup("nginx", signal);
    clock.t += 25 * HOUR;
    expect(await lookup("nginx", signal)).toEqual(releases);
    expect(api.requests).toHaveLength(2);
  });

  test("concurrent lookups of one product share a request", async () => {
    api = fakeApi(() => ({ releases }));
    const lookup = lookupAt({ t: 1_000_000 });
    const [a, b] = await Promise.all([lookup("nginx", signal), lookup("nginx", signal)]);
    expect(a).toEqual(releases);
    expect(b).toEqual(releases);
    expect(api.requests).toHaveLength(1);
  });

  test("a 429 blocks requests until Retry-After passes and serves the cache meanwhile", async () => {
    api = fakeApi((n) =>
      n === 1
        ? { releases }
        : n === 2
          ? { status: 429, headers: { "Retry-After": "120" } }
          : { releases },
    );
    const clock = { t: 1_000_000 };
    const lookup = lookupAt(clock);
    await lookup("nginx", signal);
    clock.t += 25 * HOUR;
    expect(await lookup("nginx", signal)).toEqual(releases);
    clock.t += 60_000;
    expect(await lookup("nginx", signal)).toEqual(releases);
    expect(await lookup("php", signal)).toBeUndefined();
    expect(api.requests).toHaveLength(2);
    clock.t += 61_000;
    await lookup("nginx", signal);
    expect(api.requests).toHaveLength(3);
  });

  test("a 429 without Retry-After blocks for a minute", async () => {
    api = fakeApi((n) => (n === 1 ? { status: 429 } : { releases }));
    const clock = { t: 1_000_000 };
    const lookup = lookupAt(clock);
    expect(await lookup("nginx", signal)).toBeUndefined();
    clock.t += 59_000;
    await lookup("nginx", signal);
    expect(api.requests).toHaveLength(1);
    clock.t += 2_000;
    expect(await lookup("nginx", signal)).toEqual(releases);
  });

  test("after a failed refresh a product is left alone for five minutes and the cache is served", async () => {
    api = fakeApi((n) => (n === 1 ? { releases } : n === 2 ? { status: 500 } : { releases }));
    const clock = { t: 1_000_000 };
    const lookup = lookupAt(clock);
    await lookup("nginx", signal);
    clock.t += 25 * HOUR;
    expect(await lookup("nginx", signal)).toEqual(releases);
    clock.t += 4 * 60_000;
    expect(await lookup("nginx", signal)).toEqual(releases);
    expect(api.requests).toHaveLength(2);
    clock.t += 61_000;
    await lookup("nginx", signal);
    expect(api.requests).toHaveLength(3);
  });

  test("a product that fails with no cache is not retried for five minutes", async () => {
    api = fakeApi(() => ({ status: 404 }));
    const clock = { t: 1_000_000 };
    const lookup = lookupAt(clock);
    expect(await lookup("nginx", signal)).toBeUndefined();
    expect(await lookup("nginx", signal)).toBeUndefined();
    expect(api.requests).toHaveLength(1);
    clock.t += 301_000;
    await lookup("nginx", signal);
    expect(api.requests).toHaveLength(2);
  });

  test("an unparseable answer gives none and backs off", async () => {
    api = fakeApi(() => ({ releases: [{ name: 1 } as unknown as EolRelease] }));
    const lookup = lookupAt({ t: 1_000_000 });
    expect(await lookup("nginx", signal)).toBeUndefined();
    expect(await lookup("nginx", signal)).toBeUndefined();
    expect(api.requests).toHaveLength(1);
  });

  test("a product never fetched and failing gives none", async () => {
    api = fakeApi((n) => (n === 1 ? { status: 404 } : { status: 500 }));
    const lookup = lookupAt({ t: 1_000_000 });
    expect(await lookup("nginx", signal)).toBeUndefined();
    expect(await lookup("php", signal)).toBeUndefined();
  });
});
