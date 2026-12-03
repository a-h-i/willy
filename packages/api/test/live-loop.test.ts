import { afterEach, describe, expect, test } from "bun:test";
import { AckPolicy, DeliverPolicy, jetstreamManager } from "@nats-io/jetstream";
import { encodeUser } from "@nats-io/jwt";
import { createUser } from "@nats-io/nkeys";
import {
  connect,
  jwtAuthenticator,
  type NatsConnection,
  type Status,
} from "@nats-io/transport-node";
import { DEFAULT_FILTERS } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import type { Db } from "../src/db/client";
import { companies, leads } from "../src/db/schema";
import { ensureRefreshStream, startBackgroundLoop } from "../src/live/background/loop";
import { mintServiceCreds } from "../src/live/jwt";
import { connectNats } from "../src/live/nats";
import { createListSource } from "../src/sources/repo";
import { captureLogs, closedDb, testApp } from "./helpers";
import { tcpProxy } from "./tcp-proxy";

interface TestNats {
  url: string;
  signingSeed: string;
  account: string;
}

interface Received {
  subject: string;
  body: { asOf: string; data: unknown; deleted?: true } | null;
}

const NOW = new Date("2026-12-01T10:00:00Z");
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await Promise.resolve(cleanup()).catch(() => {});
});

const configured = Boolean(
  process.env.TEST_NATS_URL && process.env.TEST_NATS_SIGNING_SEED && process.env.TEST_NATS_ACCOUNT,
);
// CI always provides NATS, so there the tests run and fail without it.
const skip = !configured && process.env.CI !== "true";

/** The NATS that `bun run nats:up` (or CI) started; throws when its variables are unset. */
function testNats(): TestNats {
  const { TEST_NATS_URL, TEST_NATS_SIGNING_SEED, TEST_NATS_ACCOUNT } = process.env;
  if (!TEST_NATS_URL || !TEST_NATS_SIGNING_SEED || !TEST_NATS_ACCOUNT) {
    throw new Error("TEST_NATS_URL, TEST_NATS_SIGNING_SEED and TEST_NATS_ACCOUNT must be set");
  }
  return { url: TEST_NATS_URL, signingSeed: TEST_NATS_SIGNING_SEED, account: TEST_NATS_ACCOUNT };
}

/** Waits until `done` holds, at most `ms`. */
async function until(done: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done()) && Date.now() < end) await Bun.sleep(20);
}

/** Resolves with the first status of `type` the connection reports. */
async function statusOf(conn: NatsConnection, type: Status["type"]): Promise<void> {
  for await (const s of conn.status()) if (s.type === type) return;
}

/** A connection with the background worker's credentials. */
async function backgroundConnection(nats: TestNats, url = nats.url): Promise<NatsConnection> {
  const creds = await mintServiceCreds(nats.signingSeed, nats.account, "background");
  const nc = await connectNats({ url, creds, name: "willy-background-test", logger: silentLogger });
  cleanups.push(() => nc.close());
  return nc;
}

/** A tab-like connection that receives `subjects` and sends refresh requests. */
async function client(nats: TestNats, subjects: string[]) {
  const user = createUser();
  const jwt = await encodeUser(
    "willy-test-client",
    user,
    nats.account,
    { subs: -1, data: -1, payload: -1, sub: { allow: subjects }, pub: { allow: ["refresh.>"] } },
    { signer: nats.signingSeed },
  );
  const nc = await connect({
    servers: nats.url,
    authenticator: jwtAuthenticator(jwt, user.getSeed()),
    reconnect: false,
  });
  cleanups.push(() => nc.close());
  const received: Received[] = [];
  for (const subject of subjects) {
    nc.subscribe(subject, {
      callback: (_err, m) => {
        received.push({ subject: m.subject, body: m.data.length ? m.json() : null });
      },
    });
  }
  await nc.flush();
  return {
    received,
    subjects: () => received.map((r) => r.subject),
    async request(subject: string, itemIds: string[] = []) {
      nc.publish(`refresh.${subject}`, JSON.stringify(itemIds));
      await nc.flush();
    },
  };
}

/** The subjects `nc` publishes from now on. */
function publishedBy(nc: NatsConnection): string[] {
  const subjects: string[] = [];
  const publish = nc.publish.bind(nc);
  nc.publish = ((subject: string, ...rest: unknown[]) => {
    subjects.push(subject);
    return (publish as (...args: unknown[]) => void)(subject, ...rest);
  }) as NatsConnection["publish"];
  return subjects;
}

const resyncs = (subjects: string[]) => subjects.filter((s) => s === "willy.resync").length;

/** A running loop on a fresh durable consumer, ready once its consumer exists; stopped and deleted after the test. */
async function startLoop(
  nc: NatsConnection,
  db: Db,
  logger: Logger = silentLogger,
  extra: { beatEveryMs?: number } = {},
) {
  const durable = `t-${crypto.randomUUID()}`;
  const jsm = await jetstreamManager(nc);
  cleanups.push(() => jsm.consumers.delete("REFRESH", durable));
  const loop = startBackgroundLoop({ db, nc, logger, durable, ...extra });
  cleanups.push(() => loop.stop());
  await consumerExists(nc, durable);
  return { loop, durable };
}

async function consumerExists(nc: NatsConnection, durable: string): Promise<void> {
  const jsm = await jetstreamManager(nc);
  for (let i = 0; i < 100; i++) {
    const found = await jsm.consumers.info("REFRESH", durable).then(
      () => true,
      () => false,
    );
    if (found) return;
    await Bun.sleep(50);
  }
  throw new Error(`consumer ${durable} never appeared`);
}

/** `db` whose first query waits for `open()`; `entered` resolves when that query starts. */
function gatedDb(db: Db) {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let first = true;
  const gated = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "execute") return value.bind(target);
      return async (...args: unknown[]) => {
        if (first) {
          first = false;
          entered.resolve();
          await gate.promise;
        }
        return value.apply(target, args);
      };
    },
  });
  return { db: gated, entered: entered.promise, open: () => gate.resolve() };
}

async function lead(db: Db, domain: string): Promise<string> {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company insert returned no row");
  await db.insert(leads).values({ companyId: row.id, status: "ready", statusAt: NOW });
  return row.id;
}

const leadSubject = (id: string) => `willy.lead.${id}`;

describe.skipIf(skip)("background loop (real NATS)", () => {
  test("a refresh request becomes a lead payload on willy.lead.<id>", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const id = await lead(db, "loman.example");
    const tab = await client(nats, [leadSubject(id)]);
    await startLoop(await backgroundConnection(nats), db);

    await tab.request(`lead.${id}`);
    await until(() => tab.received.length >= 1);

    expect(tab.subjects()).toEqual([leadSubject(id)]);
    const body = tab.received[0]?.body;
    expect(typeof body?.asOf).toBe("string");
    expect(body?.data).toMatchObject({ company: { id } });
  });

  test("builds run one at a time", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const first = await lead(db, "first.example");
    const second = await lead(db, "second.example");
    const tab = await client(nats, [leadSubject(first), leadSubject(second)]);
    const gated = gatedDb(db);
    await startLoop(await backgroundConnection(nats), gated.db);

    await tab.request(`lead.${first}`);
    await gated.entered;
    await tab.request(`lead.${second}`);
    await Bun.sleep(300);
    expect(tab.received).toEqual([]);

    gated.open();
    await until(() => tab.received.length >= 2);
    expect(tab.subjects()).toEqual([leadSubject(first), leadSubject(second)]);
  });

  test("start publishes willy.resync", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const nc = await backgroundConnection(nats);
    const published = publishedBy(nc);
    await startLoop(nc, db);

    await until(() => resyncs(published) >= 1);
    expect(resyncs(published)).toBe(1);
  });

  test("the loop publishes willy.beat at start and then every interval until it stops", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const tab = await client(nats, ["willy.beat"]);
    const { loop } = await startLoop(await backgroundConnection(nats), db, silentLogger, {
      beatEveryMs: 100,
    });

    await until(() => tab.received.length >= 3);
    expect(tab.subjects().slice(0, 3)).toEqual(["willy.beat", "willy.beat", "willy.beat"]);

    await loop.stop();
    await Bun.sleep(100);
    const after = tab.received.length;
    await Bun.sleep(300);
    expect(tab.received.length).toBe(after);
  });

  test("a throwing build publishes data null and the next build runs", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const id = await lead(db, "loman.example");
    const broken = `notalead${crypto.randomUUID().replaceAll("-", "")}`;
    const tab = await client(nats, [leadSubject(broken), leadSubject(id)]);
    await startLoop(await backgroundConnection(nats), db);

    await tab.request(`lead.${broken}`);
    await tab.request(`lead.${id}`);
    await until(() => tab.received.length >= 2);

    expect(tab.subjects()).toEqual([leadSubject(broken), leadSubject(id)]);
    expect(tab.received[0]?.body?.data).toBeNull();
    expect(tab.received[1]?.body?.data).not.toBeNull();
  });

  test("a build that cannot read the database clock publishes nothing and the next build runs", async () => {
    const nats = testNats();
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const tab = await client(nats, [leadSubject(a), leadSubject(b)]);
    const { logger, records } = captureLogs();
    await startLoop(await backgroundConnection(nats), await closedDb(), logger);

    await tab.request(`lead.${a}`);
    await tab.request(`lead.${b}`);
    const failures = () => records().filter((r) => r.msg === "live build failed");
    await until(() => failures().length >= 2);

    expect(failures().map((r) => [r.level, r.subject])).toEqual([
      [50, `lead.${a}`],
      [50, `lead.${b}`],
    ]);
    await Bun.sleep(100);
    expect(tab.received).toEqual([]);
  });

  test("ensureRefreshStream twice keeps one stream with the limits", async () => {
    const nats = testNats();
    const jsm = await jetstreamManager(await backgroundConnection(nats));

    await ensureRefreshStream(jsm);
    await ensureRefreshStream(jsm);

    const { config } = await jsm.streams.info("REFRESH");
    expect(config).toMatchObject({
      subjects: ["refresh.>"],
      storage: "memory",
      max_bytes: 16_777_216,
      max_age: 300_000_000_000,
      discard: "old",
    });
  });

  test("stop waits for the running build", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const id = await lead(db, "loman.example");
    const tab = await client(nats, [leadSubject(id)]);
    const gated = gatedDb(db);
    const { loop } = await startLoop(await backgroundConnection(nats), gated.db);

    await tab.request(`lead.${id}`);
    await gated.entered;
    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    await Bun.sleep(200);
    expect(stopped).toBe(false);

    gated.open();
    await stopping;
    await until(() => tab.received.length >= 1);
    expect(tab.subjects()).toEqual([leadSubject(id)]);
  });

  test("after a reconnect the loop recreates its consumer, publishes willy.resync and builds again", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const id = await lead(db, "loman.example");
    const tab = await client(nats, [leadSubject(id)]);
    const proxy = await tcpProxy(new URL(nats.url));
    cleanups.push(proxy.close);
    const nc = await backgroundConnection(nats, proxy.url);
    const published = publishedBy(nc);
    const { durable } = await startLoop(nc, db);
    const adminConn = await backgroundConnection(nats);
    const admin = await jetstreamManager(adminConn);
    await until(() => resyncs(published) >= 1);

    const lost = statusOf(nc, "disconnect");
    proxy.cut();
    await lost;
    await admin.consumers.delete("REFRESH", durable);
    const back = statusOf(nc, "reconnect");
    proxy.restore();
    await back;
    await consumerExists(adminConn, durable);
    await until(() => resyncs(published) >= 2);

    await tab.request(`lead.${id}`);
    await until(() => tab.subjects().includes(leadSubject(id)), 15_000);
    expect(resyncs(published)).toBeGreaterThanOrEqual(2);
    expect(tab.subjects()).toContain(leadSubject(id));
  }, 30_000);

  test("a consumer deleted while connected is recreated and builds resume", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const id = await lead(db, "loman.example");
    const tab = await client(nats, [leadSubject(id)]);
    const { logger, records } = captureLogs();
    const nc = await backgroundConnection(nats);
    const { durable } = await startLoop(nc, db, logger);
    const adminConn = await backgroundConnection(nats);
    const admin = await jetstreamManager(adminConn);

    await admin.consumers.delete("REFRESH", durable);
    const losses = () => records().filter((r) => r.msg === "refresh consumer lost: recreating it");
    await until(() => losses().length >= 1);
    await consumerExists(adminConn, durable);
    await tab.request(`lead.${id}`);
    await until(() => tab.received.length >= 1);

    expect(tab.subjects()).toEqual([leadSubject(id)]);
    expect(losses().map((r) => r.level)).toEqual([40]);
  }, 20_000);

  test("a durable left with another config is recreated and builds run", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const id = await lead(db, "loman.example");
    const tab = await client(nats, [leadSubject(id)]);
    const nc = await backgroundConnection(nats);
    const jsm = await jetstreamManager(nc);
    await ensureRefreshStream(jsm);
    const durable = `t-${crypto.randomUUID()}`;
    cleanups.push(() => jsm.consumers.delete("REFRESH", durable));
    await jsm.consumers.add("REFRESH", {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
    });
    const loop = startBackgroundLoop({ db, nc, logger: silentLogger, durable });
    cleanups.push(() => loop.stop());

    await until(async () => {
      const info = await jsm.consumers.info("REFRESH", durable).catch(() => null);
      return info?.config.deliver_policy === DeliverPolicy.New;
    });
    await tab.request(`lead.${id}`);
    await until(() => tab.received.length >= 1);

    expect(tab.subjects()).toEqual([leadSubject(id)]);
  });

  test("a throttled subject requested during its wait is built when the wait ends", async () => {
    const nats = testNats();
    const { db } = await testApp({ now: () => NOW });
    const name = `Sources ${crypto.randomUUID()}`;
    await createListSource(db, {
      name,
      config: {
        url: "https://example.com/list.md",
        format: "markdown",
        columns: { name: "Company", domain: "Domain" },
        extraColumns: [],
      },
      filters: DEFAULT_FILTERS,
      intervalMinutes: 1440,
      maxNewPerRun: 200,
      enabled: false,
    });
    const tab = await client(nats, ["willy.sources"]);
    const arrivals: number[] = [];
    const ours = () => tab.received.filter((r) => JSON.stringify(r.body).includes(name));
    await startLoop(await backgroundConnection(nats), db);

    await tab.request("sources");
    await until(() => ours().length >= 1);
    arrivals.push(Date.now());
    await tab.request("sources");
    await until(() => ours().length >= 2, 5_000);
    arrivals.push(Date.now());

    expect(ours()).toHaveLength(2);
    expect((arrivals[1] as number) - (arrivals[0] as number)).toBeGreaterThanOrEqual(1_500);
  });
});
