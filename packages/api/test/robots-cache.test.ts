import { beforeEach, describe, expect, test } from "bun:test";
import type { RobotsLookupResponse, RobotsResult } from "@willy/shared";
import type { Db } from "../src/db/client";
import { runSweeps } from "../src/scheduler";
import { createWorkerToken } from "../src/workers/tokens";
import { captureLogs, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["anon"];

const T0 = new Date("2026-06-01T12:00:00Z");
const ORIGIN = "https://loman.example";
const READ: RobotsResult = {
  rules: [{ allow: false, path: "/private" }],
  sitemaps: ["https://loman.example/sitemap.xml"],
};
const UNAVAILABLE = { rules: "deny-all", sitemaps: [], unavailable: true };

let app: App;
let db: Db;
let token: string;
let clock: Date;

beforeEach(async () => {
  clock = T0;
  ({ anon: app, db } = await testApp({ now: () => clock }));
  token = (await createWorkerToken(db, "a")).token;
});

const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);
const auth = (t = token) => ({ authorization: `Bearer ${t}` });

const store = (body: unknown, t = token) =>
  app.request("/workers/robots", {
    method: "POST",
    headers: { ...auth(t), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const lookup = (origin = ORIGIN, t = token) =>
  app.request(`/workers/robots?origin=${encodeURIComponent(origin)}`, { headers: auth(t) });

const DAY = 24 * 60;
const at = (n: number) => minutes(n).toISOString();
const read = (robots: RobotsResult = READ, more: object = {}) =>
  store({ outcome: "read", origin: ORIGIN, robots, ...more });
const entry = async (origin = ORIGIN) =>
  ((await (await lookup(origin)).json()) as RobotsLookupResponse).robots;

describe("robots cache routes", () => {
  test("a stored result is looked up with its validators, due for revalidation after 24 h", async () => {
    expect(
      (await read(READ, { etag: '"v1"', lastModified: "Mon, 01 Jun 2026 10:00:00 GMT" })).status,
    ).toBe(204);
    clock = minutes(60);
    const res = await lookup();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      robots: {
        ...READ,
        etag: '"v1"',
        lastModified: "Mon, 01 Jun 2026 10:00:00 GMT",
        revalidateAt: at(DAY),
        expiresAt: at(30 * DAY),
      },
    });
  });

  test("an entry past 30 days is not returned", async () => {
    await read();
    clock = minutes(30 * DAY - 1);
    expect(await entry()).not.toBeNull();
    clock = minutes(30 * DAY + 1);
    expect(await entry()).toBeNull();
  });

  test("an unknown origin has no entry", async () => {
    expect(await entry("https://other.example")).toBeNull();
  });

  test("a 304 renews the entry for 24 h and its 30 days", async () => {
    await read(READ, { etag: '"v1"' });
    clock = minutes(2 * DAY);
    expect((await store({ outcome: "not_modified", origin: ORIGIN })).status).toBe(204);
    expect(await entry()).toMatchObject({
      ...READ,
      etag: '"v1"',
      revalidateAt: at(3 * DAY),
      expiresAt: at(32 * DAY),
    });
  });

  test("a 200 replaces the entry", async () => {
    await read(READ, { etag: '"v1"' });
    clock = minutes(2 * DAY);
    await read({ rules: "allow-all", sitemaps: [] }, { etag: '"v2"' });
    expect(await entry()).toEqual({
      rules: "allow-all",
      sitemaps: [],
      etag: '"v2"',
      revalidateAt: at(3 * DAY),
      expiresAt: at(32 * DAY),
    });
  });

  test("unavailable during revalidation keeps the old rules, unrenewed, and delays the next try 5 minutes", async () => {
    await read(READ, { etag: '"v1"' });
    clock = minutes(2 * DAY);
    await store({ outcome: "unavailable", origin: ORIGIN, robots: UNAVAILABLE });
    expect(await entry()).toEqual({
      ...READ,
      etag: '"v1"',
      revalidateAt: at(2 * DAY + 5),
      expiresAt: at(30 * DAY),
    });
  });

  test("unavailable close to the 30 days does not keep the entry past them", async () => {
    await read();
    clock = minutes(30 * DAY - 2);
    await store({ outcome: "unavailable", origin: ORIGIN, robots: UNAVAILABLE });
    expect((await entry())?.revalidateAt).toBe(at(30 * DAY));
  });

  test("unavailable with no entry is cached 5 minutes", async () => {
    await store({ outcome: "unavailable", origin: ORIGIN, robots: UNAVAILABLE });
    clock = minutes(4);
    expect(await entry()).toMatchObject({ ...UNAVAILABLE, revalidateAt: at(5), expiresAt: at(5) });
    clock = minutes(6);
    expect(await entry()).toBeNull();
  });

  test("a 304 for an origin with no entry stores nothing", async () => {
    await store({ outcome: "not_modified", origin: ORIGIN });
    expect(await entry()).toBeNull();
  });

  test("a wrong token is refused", async () => {
    expect((await lookup(ORIGIN, "nope")).status).toBe(401);
    expect((await store({ outcome: "read", origin: ORIGIN, robots: READ }, "nope")).status).toBe(
      401,
    );
  });

  test("an origin that is not an http(s) origin is refused with issues", async () => {
    const res = await store({
      outcome: "read",
      origin: "https://loman.example/path",
      robots: READ,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
    expect((await lookup("ftp://loman.example")).status).toBe(400);
  });

  test("a late unavailable answer does not pull a fresh entry's revalidation forward", async () => {
    await read();
    clock = minutes(1);
    await store({ outcome: "unavailable", origin: ORIGIN, robots: UNAVAILABLE });
    expect(await entry()).toMatchObject({
      ...READ,
      revalidateAt: at(DAY),
      expiresAt: at(30 * DAY),
    });
  });

  test("a read result that says unreachable is refused", async () => {
    const res = await read({ ...READ, unreachable: true });
    expect(res.status).toBe(400);
  });

  test("a body past 1 MB is refused", async () => {
    const rules = Array.from({ length: 600 }, (_, i) => ({
      allow: false,
      path: `/${i}${"x".repeat(2000)}`,
    }));
    const res = await read({ rules, sitemaps: [] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
    expect(await entry()).toBeNull();
  });

  test("lookups and stores log their request at debug", async () => {
    const logs = captureLogs();
    ({ anon: app, db } = await testApp({ now: () => clock, logger: logs.logger }));
    token = (await createWorkerToken(db, "a")).token;
    await read();
    await lookup();
    const requests = logs.records().filter((r) => r.msg === "request");
    expect(requests.map((r) => [r.route, r.level])).toEqual([
      ["/workers/robots", 20],
      ["/workers/robots", 20],
    ]);
  });

  test("the sweep deletes expired entries", async () => {
    await store({ outcome: "unavailable", origin: ORIGIN, robots: UNAVAILABLE });
    await store({ outcome: "read", origin: "https://other.example", robots: READ });
    const swept = await runSweeps(db, minutes(6));
    expect(swept.robotsDeleted).toBe(1);
    clock = minutes(1);
    expect(await entry("https://other.example")).not.toBeNull();
  });
});
