import { afterEach, describe, expect, test } from "bun:test";
import {
  AckPolicy,
  DeliverPolicy,
  DiscardPolicy,
  type JetStreamManager,
  jetstream,
  jetstreamManager,
  StorageType,
} from "@nats-io/jetstream";
import {
  connect,
  jwtAuthenticator,
  type NatsConnection,
  PermissionViolationError,
  wsconnect,
} from "@nats-io/transport-node";
import { webOrigin } from "../src/config";
import { mintBrowserJwt, mintServiceCreds } from "../src/live/jwt";
import { liveCookieName } from "../src/live/keys";

interface TestNats {
  url: string;
  wsUrl: string;
  signingSeed: string;
  account: string;
}

/** The NATS that `bun run nats:up` (or CI) started; throws when its variables are unset. */
function testNats(): TestNats {
  const { TEST_NATS_URL, TEST_NATS_WS_URL, TEST_NATS_SIGNING_SEED, TEST_NATS_ACCOUNT } =
    process.env;
  if (!TEST_NATS_URL || !TEST_NATS_WS_URL || !TEST_NATS_SIGNING_SEED || !TEST_NATS_ACCOUNT) {
    throw new Error(
      "TEST_NATS_URL, TEST_NATS_WS_URL, TEST_NATS_SIGNING_SEED and TEST_NATS_ACCOUNT must be set",
    );
  }
  return {
    url: TEST_NATS_URL,
    wsUrl: TEST_NATS_WS_URL,
    signingSeed: TEST_NATS_SIGNING_SEED,
    account: TEST_NATS_ACCOUNT,
  };
}

const NativeWebSocket = globalThis.WebSocket;
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  globalThis.WebSocket = NativeWebSocket;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

/** Makes the next `wsconnect` send these headers, as a browser sends `Origin` and its cookies. */
function browserHeaders(headers: Record<string, string>): void {
  globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, { headers, protocols } as unknown as string[]);
    }
  } as typeof WebSocket;
}

async function service(nats: TestNats, role: "publisher" | "background"): Promise<NatsConnection> {
  const creds = await mintServiceCreds(nats.signingSeed, nats.account, role);
  const nc = await connect({
    servers: nats.url,
    authenticator: jwtAuthenticator(creds.jwt, creds.seed),
    reconnect: false,
  });
  cleanups.push(() => nc.close());
  return nc;
}

async function browser(nats: TestNats, origin = webOrigin()): Promise<NatsConnection> {
  const { jwt } = await mintBrowserJwt(nats.signingSeed, nats.account, "user-1", new Date());
  browserHeaders({ Origin: origin, Cookie: `${liveCookieName(webOrigin())}=${jwt}` });
  const nc = await wsconnect({ servers: nats.wsUrl, reconnect: false, timeout: 3_000 });
  cleanups.push(() => nc.close());
  return nc;
}

/** The connection's async errors, collected as they arrive. */
function errorsOf(nc: NatsConnection): Error[] {
  const errors: Error[] = [];
  (async () => {
    for await (const s of nc.status()) if (s.type === "error") errors.push(s.error);
  })();
  return errors;
}

async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await Bun.sleep(20);
}

/** The REFRESH stream and a fresh durable consumer of `subject`, deleted after the test. */
async function refreshConsumer(bg: NatsConnection, subject: string) {
  const jsm: JetStreamManager = await jetstreamManager(bg);
  await jsm.streams.add({
    name: "REFRESH",
    subjects: ["refresh.>"],
    storage: StorageType.Memory,
    max_bytes: 16_777_216,
    max_age: 5 * 60 * 1e9,
    discard: DiscardPolicy.Old,
  });
  const durable = `t-${crypto.randomUUID()}`;
  await jsm.consumers.add("REFRESH", {
    durable_name: durable,
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.New,
    filter_subject: subject,
    ack_wait: 1e9,
  });
  cleanups.push(() => jsm.consumers.delete("REFRESH", durable));
  return jetstream(bg).consumers.get("REFRESH", durable);
}

async function fetchSubjects(
  consumer: Awaited<ReturnType<typeof refreshConsumer>>,
  expires: number,
  ack: boolean,
): Promise<string[]> {
  const subjects: string[] = [];
  for await (const m of await consumer.fetch({ max_messages: 10, expires })) {
    subjects.push(m.subject);
    if (ack) m.ack();
  }
  return subjects;
}

const configured = Boolean(
  process.env.TEST_NATS_URL &&
    process.env.TEST_NATS_WS_URL &&
    process.env.TEST_NATS_SIGNING_SEED &&
    process.env.TEST_NATS_ACCOUNT,
);
// CI always provides NATS, so there the tests run and fail without it.
const skip = !configured && process.env.CI !== "true";
if (skip)
  console.warn("real-NATS tests skipped: TEST_NATS_* unset; run bun run nats:up and export them");

describe.skipIf(skip)("NATS auth (real NATS)", () => {
  test("a publisher connection publishes refresh.lead.x and a background connection reads it", async () => {
    const nats = testNats();
    const subject = `refresh.lead.${crypto.randomUUID()}`;
    const consumer = await refreshConsumer(await service(nats, "background"), subject);
    const pub = await service(nats, "publisher");

    pub.publish(subject);
    await pub.flush();

    expect(await fetchSubjects(consumer, 2_000, true)).toEqual([subject]);
  });

  test("a browser JWT over WebSocket receives willy.leads and its publish is refused", async () => {
    const nats = testNats();
    const bg = await service(nats, "background");
    const tab = await browser(nats);
    const errors = errorsOf(tab);
    const marker = crypto.randomUUID();
    const received: string[] = [];
    tab.subscribe("willy.leads", {
      callback: (_e, m) => {
        received.push(m.string());
      },
    });
    await tab.flush();

    bg.publish("willy.leads", `from background ${marker}`);
    await bg.flush();
    tab.publish("willy.leads", `from tab ${marker}`);
    await until(() => received.includes(`from background ${marker}`) && errors.length > 0);
    await Bun.sleep(200);

    expect(received.filter((body) => body.endsWith(marker))).toEqual([`from background ${marker}`]);
    expect(errors[0]).toBeInstanceOf(PermissionViolationError);
    expect(errors[0]).toMatchObject({ operation: "publish", subject: "willy.leads" });
  });

  test("a browser JWT cannot subscribe to refresh.>", async () => {
    const nats = testNats();
    const tab = await browser(nats);
    const received: string[] = [];
    const sub = tab.subscribe("refresh.>", {
      callback: (_e, m) => {
        if (m) received.push(m.subject);
      },
    });

    const closedWith = await Promise.race([sub.closed, Bun.sleep(2_000).then(() => "open")]);

    expect(closedWith).toBeInstanceOf(PermissionViolationError);
    expect(closedWith).toMatchObject({ operation: "subscription", subject: "refresh.>" });
    expect(received).toEqual([]);
  });

  test("a browser JWT is refused on the client port", async () => {
    const nats = testNats();
    const { jwt } = await mintBrowserJwt(nats.signingSeed, nats.account, "user-1", new Date());

    await expect(
      connect({
        servers: nats.url,
        authenticator: jwtAuthenticator(jwt),
        reconnect: false,
        timeout: 3_000,
      }),
    ).rejects.toThrow(/Authorization Violation/);
  });

  test("a WebSocket from another origin is refused", async () => {
    const nats = testNats();

    await expect(browser(nats, "http://evil.example:5173")).rejects.toThrow();
    expect((await browser(nats)).isClosed()).toBe(false);
  });

  test("the background's credentials cannot create another stream", async () => {
    const nats = testNats();
    const jsm = await jetstreamManager(await service(nats, "background"));

    await expect(
      jsm.streams.add({
        name: `T${crypto.randomUUID().replaceAll("-", "")}`,
        subjects: [`t.${crypto.randomUUID()}`],
        storage: StorageType.Memory,
      }),
    ).rejects.toThrow(/Permissions Violation/);
  });

  test("a background connection fetches and acks a refresh request and it is not redelivered", async () => {
    const nats = testNats();
    const subject = `refresh.lead.${crypto.randomUUID()}`;
    const consumer = await refreshConsumer(await service(nats, "background"), subject);
    const pub = await service(nats, "publisher");
    pub.publish(subject);
    await pub.flush();

    expect(await fetchSubjects(consumer, 2_000, true)).toEqual([subject]);
    await Bun.sleep(3_000);
    expect(await fetchSubjects(consumer, 1_000, false)).toEqual([]);
  }, 15_000);
});
