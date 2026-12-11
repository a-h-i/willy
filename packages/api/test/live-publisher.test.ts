import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { encodeUser } from "@nats-io/jwt";
import { createUser } from "@nats-io/nkeys";
import {
  connect,
  jwtAuthenticator,
  type NatsConnection,
  type Status,
} from "@nats-io/transport-node";
import { silentLogger } from "@willy/shared/log";
import { eq } from "drizzle-orm";
import { settings } from "../src/db/schema";
import { mintServiceCreds } from "../src/live/jwt";
import { accountPublicKey, newNatsKeys } from "../src/live/keys";
import { connectNats, startPublishers } from "../src/live/nats";
import {
  natsBroadcastPublisher,
  natsRefreshPublisher,
  refreshMessages,
} from "../src/live/publisher";
import { broadcast, touch } from "../src/live/touch";
import { captureLogs, testApp, testDb } from "./helpers";
import { tcpProxy } from "./tcp-proxy";

interface TestNats {
  url: string;
  signingSeed: string;
  account: string;
}

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await Promise.resolve(cleanup()).catch(() => {});
});

/** A loopback port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Resolves with the first status of `type` the connection reports. */
async function statusOf(conn: NatsConnection, type: Status["type"]): Promise<void> {
  for await (const s of conn.status()) if (s.type === type) return;
}

/** A connection that subscribes to `subjects` and the messages it received. */
async function spy(nats: TestNats, subjects: string[]) {
  const user = createUser();
  const jwt = await encodeUser(
    "willy-test-spy",
    user,
    nats.account,
    { subs: -1, data: -1, payload: -1, sub: { allow: subjects }, pub: { deny: [">"] } },
    { signer: nats.signingSeed },
  );
  const nc = await connect({
    servers: nats.url,
    authenticator: jwtAuthenticator(jwt, user.getSeed()),
    reconnect: false,
  });
  cleanups.push(() => nc.close());
  const received: { subject: string; itemIds: string[] }[] = [];
  for (const subject of subjects) {
    nc.subscribe(subject, {
      callback: (_err, m) => {
        received.push({ subject: m.subject, itemIds: m.data.length ? m.json<string[]>() : [] });
      },
    });
  }
  await nc.flush();
  return { received };
}

/** Waits until `done` holds, at most 5 s. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(50);
}

/** A connection whose status events the test emits and whose publishes it records. */
function fakeConnection() {
  const published: string[] = [];
  const pending: Status[] = [];
  let wake: (() => void) | undefined;
  const refused = new Set<string>();
  const conn = {
    publish: (subject: string) => {
      if (refused.has(subject)) throw new Error(`refused ${subject}`);
      published.push(subject);
    },
    isClosed: () => false,
    status: () => ({
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = pending.shift();
          if (next) yield next;
          else await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    }),
  };
  const emit = async (type: "disconnect" | "reconnect") => {
    pending.push({ type, server: "fake" } as Status);
    wake?.();
    await Bun.sleep(1);
  };
  return { conn: conn as unknown as NatsConnection, published, emit, refused };
}

/** Publisher settings for a NATS at `url` with a fresh, unknown account. */
function strangerNats(url: string) {
  const keys = newNatsKeys();
  return { url, wsUrl: url, signingSeed: keys.signingSeed, account: accountPublicKey(keys) };
}

async function publisherConnection(nats: TestNats, url: string) {
  const creds = await mintServiceCreds(nats.signingSeed, nats.account, "publisher");
  const conn = await connectNats({ url, creds, name: "willy-api-test", logger: silentLogger });
  cleanups.push(() => conn.close());
  return { conn, publisher: natsRefreshPublisher(conn, silentLogger) };
}

describe("refresh messages", () => {
  test("group topics by subject, log items of one lead together", () => {
    expect(
      refreshMessages([
        { kind: "leadLog", companyId: "c1", itemId: "i1" },
        { kind: "issues" },
        { kind: "lead", companyId: "c1" },
        { kind: "leadLog", companyId: "c1", itemId: "i2" },
        { kind: "issues" },
      ]),
    ).toEqual([
      { subject: "refresh.leadLog.c1", itemIds: ["i1", "i2"] },
      { subject: "refresh.issues", itemIds: [] },
      { subject: "refresh.lead.c1", itemIds: [] },
    ]);
  });
});

describe("refresh publisher", () => {
  test("sends nothing while disconnected and resyncs before sending again after a reconnect", async () => {
    const { conn, published, emit } = fakeConnection();
    const publisher = natsRefreshPublisher(conn, silentLogger);
    publisher.publish([{ kind: "lead", companyId: "a" }]);
    await emit("disconnect");
    publisher.publish([{ kind: "lead", companyId: "b" }]);
    expect(published).toEqual(["refresh.lead.a"]);
    await emit("reconnect");
    publisher.publish([{ kind: "lead", companyId: "c" }]);
    expect(published).toEqual(["refresh.lead.a", "willy.resync", "refresh.lead.c"]);
  });
});

describe("broadcast publisher", () => {
  test("a publish that throws drops only its own message", () => {
    const { conn, published, refused } = fakeConnection();
    refused.add("broadcast.b");
    const { logger, records } = captureLogs();
    natsBroadcastPublisher(conn, logger).publish([
      { subject: "a", data: 1 },
      { subject: "b", data: 2 },
      { subject: "c", data: 3 },
    ]);
    expect(published).toEqual(["broadcast.a", "broadcast.c"]);
    expect(records().filter((r) => r.msg === "broadcast publish failed")).toHaveLength(1);
  });
});

/** Commits one transaction holding a broadcast. */
async function commitBroadcast(): Promise<void> {
  const db = await testDb();
  await db.transaction(async (tx) => broadcast(tx, { subject: "x", data: null }));
}

const droppedCounts = (records: Record<string, unknown>[]) =>
  records.filter((r) => r.msg === "broadcasts dropped").map((r) => [r.reason, r.count]);

describe("broadcasts without a NATS connection", () => {
  test("are dropped with a count while NATS is not configured", async () => {
    const { logger, records } = captureLogs();
    const live = startPublishers(null, logger, "willy-api-test");
    cleanups.push(() => live.drain());
    await commitBroadcast();
    expect(droppedCounts(records())).toEqual([["nats not configured", 1]]);
  });

  test("are dropped with a count before the first connect and after drain", async () => {
    const proxy = await tcpProxy(new URL(`nats://127.0.0.1:${await closedPort()}`), { up: false });
    cleanups.push(proxy.close);
    const { logger, records } = captureLogs();
    const live = startPublishers(strangerNats(proxy.url), logger, "willy-api-test");
    await commitBroadcast();
    await live.drain();
    await commitBroadcast();
    expect(droppedCounts(records())).toEqual([
      ["nats not connected yet", 1],
      ["nats drained", 1],
    ]);
  });
});

describe("NATS unreachable", () => {
  test("an unreachable NATS stops retrying after drain", async () => {
    const proxy = await tcpProxy(new URL(`nats://127.0.0.1:${await closedPort()}`), { up: false });
    cleanups.push(proxy.close);
    const live = startPublishers(strangerNats(proxy.url), silentLogger, "willy-api-test");
    await until(() => proxy.dials() >= 1);
    expect(proxy.dials()).toBeGreaterThanOrEqual(1);
    await live.drain();
    await Bun.sleep(2_500);
    const settled = proxy.dials();
    await Bun.sleep(3_000);
    expect(proxy.dials()).toBe(settled);
    expect(await live.ready(10)).toBe(false);
  }, 15_000);

  test("the API serves and writes with NATS unreachable", async () => {
    const keys = newNatsKeys();
    const live = startPublishers(
      {
        url: `nats://127.0.0.1:${await closedPort()}`,
        wsUrl: `ws://127.0.0.1:${await closedPort()}`,
        signingSeed: keys.signingSeed,
        account: accountPublicKey(keys),
      },
      silentLogger,
      "willy-api-test",
    );
    cleanups.push(() => live.drain());
    const { anon, db } = await testApp();
    const res = await anon.request("/health");
    expect(res.status).toBe(200);
    await db.transaction(async (tx) => {
      await tx.insert(settings).values({ key: "live-test", value: 1 });
      touch(tx, { kind: "settings" });
    });
    const rows = await db.select().from(settings).where(eq(settings.key, "live-test"));
    expect(rows).toHaveLength(1);
  });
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

describe.skipIf(skip)("refresh publisher (real NATS)", () => {
  test("published topics arrive on refresh subjects", async () => {
    const nats = testNats();
    const company = crypto.randomUUID();
    const watcher = await spy(nats, [
      `refresh.lead.${company}`,
      `refresh.leadLog.${company}`,
      `refresh.card.${company}`,
    ]);
    const { publisher } = await publisherConnection(nats, nats.url);
    publisher.publish([
      { kind: "lead", companyId: company },
      { kind: "leadLog", companyId: company, itemId: "i1" },
      { kind: "card", companyId: company },
      { kind: "leadLog", companyId: company, itemId: "i2" },
    ]);
    await until(() => watcher.received.length >= 3);
    expect(watcher.received).toEqual([
      { subject: `refresh.lead.${company}`, itemIds: [] },
      { subject: `refresh.leadLog.${company}`, itemIds: ["i1", "i2"] },
      { subject: `refresh.card.${company}`, itemIds: [] },
    ]);
  });

  test("a reconnect publishes willy.resync and nothing sent while disconnected", async () => {
    const nats = testNats();
    const proxy = await tcpProxy(new URL(nats.url));
    cleanups.push(proxy.close);
    const before = crypto.randomUUID();
    const after = crypto.randomUUID();
    const watcher = await spy(nats, [
      `refresh.lead.${before}`,
      `refresh.lead.${after}`,
      "willy.resync",
    ]);
    const { conn, publisher } = await publisherConnection(nats, proxy.url);
    const lost = statusOf(conn, "disconnect");
    proxy.cut();
    await lost;
    await Bun.sleep(50);
    publisher.publish([{ kind: "lead", companyId: before }]);
    const back = statusOf(conn, "reconnect");
    proxy.restore();
    await back;
    publisher.publish([{ kind: "lead", companyId: after }]);
    const subjects = () => watcher.received.map((m) => m.subject);
    await until(() => subjects().includes(`refresh.lead.${after}`));
    await Bun.sleep(200);
    expect(subjects()).toContain("willy.resync");
    expect(subjects().filter((s) => s !== "willy.resync")).toEqual([`refresh.lead.${after}`]);
  }, 20_000);

  test("a first connect after NATS comes up publishes willy.resync", async () => {
    const nats = testNats();
    const proxy = await tcpProxy(new URL(nats.url), { up: false });
    cleanups.push(proxy.close);
    const company = crypto.randomUUID();
    const watcher = await spy(nats, [`refresh.lead.${company}`, "willy.resync"]);
    const live = startPublishers(
      { url: proxy.url, wsUrl: proxy.url, signingSeed: nats.signingSeed, account: nats.account },
      silentLogger,
      "willy-api-test",
    );
    cleanups.push(() => live.drain());
    await until(() => proxy.dials() >= 1);
    expect(await live.ready(100)).toBe(false);
    proxy.restore();
    expect(await live.ready(10_000)).toBe(true);
    touch(await testDb(), { kind: "lead", companyId: company });
    const subjects = () => watcher.received.map((m) => m.subject);
    await until(() => subjects().includes(`refresh.lead.${company}`));
    expect(subjects()).toContain("willy.resync");
    expect(subjects()).toContain(`refresh.lead.${company}`);
  }, 20_000);

  test("a rejected credential is logged once as an error", async () => {
    const nats = testNats();
    const { logger, lines, records } = captureLogs();
    const stranger = strangerNats(nats.url);
    const live = startPublishers(stranger, logger, "willy-api-test");
    cleanups.push(() => live.drain());
    const refusals = () => records().filter((r) => r.msg === "nats refused the credentials");
    await until(() => refusals().length >= 1);
    await Bun.sleep(4_500);
    expect(refusals()).toHaveLength(1);
    expect(refusals()[0]?.level).toBe(50);
    expect(lines.join("\n")).not.toContain(stranger.signingSeed);
  }, 20_000);
});
