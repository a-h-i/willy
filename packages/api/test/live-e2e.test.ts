import { afterEach, describe, expect, test } from "bun:test";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  connect,
  credsAuthenticator,
  type NatsConnection,
  PermissionViolationError,
  wsconnect,
} from "@nats-io/transport-node";
import { type LeadDetail, LIVE, type LiveCardsPayload, type LiveToken } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { type NatsConfig, webOrigin } from "../src/config";
import { companies, leads, services } from "../src/db/schema";
import { startRun } from "../src/engine";
import { startBackgroundLoop } from "../src/live/background/loop";
import { mintConsumerCreds, mintServiceCreds } from "../src/live/jwt";
import { connectNats, startPublishers } from "../src/live/nats";
import {
  noBroadcastPublisher,
  noRefreshPublisher,
  setBroadcastPublisher,
  setRefreshPublisher,
} from "../src/live/touch";
import { insertPipeline } from "./engine-fixtures";
import { ACTIVATED, testApp } from "./helpers";
import { tcpProxy } from "./tcp-proxy";

const NativeWebSocket = globalThis.WebSocket;
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  globalThis.WebSocket = NativeWebSocket;
  setRefreshPublisher(noRefreshPublisher);
  setBroadcastPublisher(noBroadcastPublisher);
  for (const cleanup of cleanups.splice(0).reverse())
    await Promise.resolve(cleanup()).catch(() => {});
});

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

/** The NATS that `bun run nats:up` (or CI) started; throws when its variables are unset. */
function testNats(url?: string): NatsConfig {
  const { TEST_NATS_URL, TEST_NATS_WS_URL, TEST_NATS_SIGNING_SEED, TEST_NATS_ACCOUNT } =
    process.env;
  if (!TEST_NATS_URL || !TEST_NATS_WS_URL || !TEST_NATS_SIGNING_SEED || !TEST_NATS_ACCOUNT) {
    throw new Error(
      "TEST_NATS_URL, TEST_NATS_WS_URL, TEST_NATS_SIGNING_SEED and TEST_NATS_ACCOUNT must be set",
    );
  }
  return {
    url: url ?? TEST_NATS_URL,
    wsUrl: TEST_NATS_WS_URL,
    signingSeed: TEST_NATS_SIGNING_SEED,
    account: TEST_NATS_ACCOUNT,
  };
}

async function until(done: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await Bun.sleep(20);
}

/** The API publisher and a background loop on a unique durable, over `nats`. */
async function runLive(nats: NatsConfig, db: Awaited<ReturnType<typeof testApp>>["db"]) {
  const publishing = startPublishers(nats, silentLogger, "willy-api-e2e");
  cleanups.push(() => publishing.drain());
  expect(await publishing.ready(5_000)).toBe(true);
  const creds = await mintServiceCreds(nats.signingSeed, nats.account, "background");
  const nc = await connectNats({
    url: nats.url,
    creds,
    name: "willy-background-e2e",
    logger: silentLogger,
  });
  cleanups.push(() => nc.close());
  const durable = `e2e-${crypto.randomUUID()}`;
  const jsm = await jetstreamManager(nc);
  cleanups.push(() => jsm.consumers.delete("REFRESH", durable));
  const loop = startBackgroundLoop({ db, nc, logger: silentLogger, durable });
  cleanups.push(() => loop.stop());
  for (let i = 0; i < 100; i++) {
    if (
      await jsm.consumers.info("REFRESH", durable).then(
        () => true,
        () => false,
      )
    )
      return;
    await Bun.sleep(50);
  }
  throw new Error("background consumer never appeared");
}

/** A WebSocket connection authenticated only by the cookie `POST /live/token` set, sent with the dashboard's `Origin`. */
async function browserTab(
  app: Awaited<ReturnType<typeof testApp>>["app"],
): Promise<NatsConnection> {
  const res = await app.request("/live/token", {
    method: "POST",
    headers: { origin: webOrigin() },
  });
  const token = (await res.json()) as LiveToken;
  if (!token.live) throw new Error("the token route answered not live");
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, {
        headers: { Origin: webOrigin(), Cookie: cookie },
        protocols,
      } as unknown as string[]);
    }
  } as typeof WebSocket;
  const nc = await wsconnect({ servers: token.url, reconnect: false, timeout: 3_000 });
  cleanups.push(() => nc.close());
  return nc;
}

async function seedLead(db: Awaited<ReturnType<typeof testApp>>["db"]): Promise<string> {
  const [company] = await db
    .insert(companies)
    .values({ domain: "loman.example", name: "Loman" })
    .returning();
  if (!company) throw new Error("company insert returned no row");
  await db.insert(leads).values({ companyId: company.id, status: "ready", statusAt: new Date() });
  await db.insert(services).values({
    slug: "web",
    name: "Web",
    pitch: "pitch",
    priorityWeight: 1,
    ...ACTIVATED,
  });
  return company.id;
}

const move = (app: Awaited<ReturnType<typeof testApp>>["app"], id: string) =>
  app.request(`/leads/${id}/transitions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: "contacted", services: ["web"] }),
  });

describe.skipIf(skip)("live updates end to end (real NATS)", () => {
  test("a committed lead move reaches a browser-JWT WebSocket as a LeadDetail on willy.lead.<id> and a card on willy.leads", async () => {
    const nats = testNats();
    const { app, db } = await testApp({ nats });
    const id = await seedLead(db);
    await runLive(nats, db);
    const tab = await browserTab(app);
    const details: { asOf: string; data: LeadDetail }[] = [];
    const cards: { asOf: string; data: LiveCardsPayload }[] = [];
    tab.subscribe(LIVE.lead(id), { callback: (_e, m) => void details.push(m.json()) });
    tab.subscribe(LIVE.leads, { callback: (_e, m) => void cards.push(m.json()) });
    await tab.flush();

    expect((await move(app, id)).status).toBe(201);
    await until(() => details.some((d) => d.data.status === "contacted") && cards.length > 0);

    const detail = details.find((d) => d.data.status === "contacted");
    expect(detail?.data).toMatchObject({ company: { id }, status: "contacted" });
    const card = cards.flatMap((c) => c.data.cards).find((c) => c.companyId === id);
    expect(card).toMatchObject({ companyId: id, status: "contacted" });
  }, 20_000);

  test("the browser connection cannot publish or read refresh.>", async () => {
    const nats = testNats();
    const { app } = await testApp({ nats });
    const tab = await browserTab(app);
    const errors: Error[] = [];
    void (async () => {
      for await (const s of tab.status()) if (s.type === "error") errors.push(s.error);
    })();

    const read = tab.subscribe("refresh.>");
    tab.publish(`refresh.lead.${crypto.randomUUID()}`);
    const closedWith = await Promise.race([read.closed, Bun.sleep(2_000).then(() => "open")]);
    await until(() => errors.length > 0);

    expect(closedWith).toBeInstanceOf(PermissionViolationError);
    expect(errors.some((e) => e instanceof PermissionViolationError)).toBe(true);
    expect(errors.map((e) => (e as PermissionViolationError).operation)).toContain("publish");
  });

  test("the API keeps serving and writing while its NATS connection is down", async () => {
    const real = testNats();
    const proxy = await tcpProxy(new URL(real.url));
    cleanups.push(proxy.close);
    const nats = testNats(proxy.url);
    const { app, db } = await testApp({ nats });
    const id = await seedLead(db);
    const publishing = startPublishers(nats, silentLogger, "willy-api-e2e-down");
    cleanups.push(() => publishing.drain());
    expect(await publishing.ready(5_000)).toBe(true);

    proxy.cut();
    const started = Date.now();
    const written = await move(app, id);
    const read = await app.request(`/leads/${id}`);

    expect(written.status).toBe(201);
    expect(read.status).toBe(200);
    expect(((await read.json()) as LeadDetail).status).toBe("contacted");
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 20_000);
  test("a broadcast node's message reaches a consumer holding nats:consumer-creds creds, over a standard and a WebSocket connection, and the consumer cannot publish", async () => {
    const nats = testNats();
    const { db, user } = await testApp({ nats });
    const publishing = startPublishers(nats, silentLogger, "willy-api-e2e-broadcast");
    cleanups.push(() => publishing.drain());
    expect(await publishing.ready(5_000)).toBe(true);
    const creds = new TextEncoder().encode(
      (await mintConsumerCreds(nats.signingSeed, nats.account, { days: 1, now: new Date() })).creds,
    );
    const standard = await connect({
      servers: nats.url,
      authenticator: credsAuthenticator(creds),
      reconnect: false,
    });
    cleanups.push(() => standard.close());
    const ws = await wsconnect({
      servers: nats.wsUrl,
      authenticator: credsAuthenticator(creds),
      reconnect: false,
      timeout: 3_000,
    });
    cleanups.push(() => ws.close());
    const subject = `e2e.${crypto.randomUUID()}`;
    const received: { subject: string; data: Record<string, unknown> }[] = [];
    for (const nc of [standard, ws]) {
      nc.subscribe("broadcast.>", {
        callback: (_e, m) => {
          if (m.subject === `broadcast.${subject}`)
            received.push({ subject: m.subject, data: m.json() });
        },
      });
      await nc.flush();
    }
    const pipelineId = await insertPipeline(db, {
      nodes: [{ id: "tell", type: "broadcast", config: { subject, payload: '{"n": 1}' } }],
      edges: [],
    });

    await db.transaction((tx) =>
      startRun(tx, { pipelineId, entity: null, trigger: { kind: "click", userId: user.id } }),
    );
    await until(() => received.length === 2);

    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      subject: `broadcast.${subject}`,
      data: { pipeline: { id: pipelineId, version: 1 }, node: "tell", payload: { n: 1 } },
    });
    const errors: Error[] = [];
    void (async () => {
      for await (const st of standard.status()) if (st.type === "error") errors.push(st.error);
    })();
    standard.publish(`broadcast.${subject}`, "forged");
    await until(() => errors.length > 0, 2_000);
    expect(errors.map((e) => (e as PermissionViolationError).operation)).toContain("publish");
    expect(received).toHaveLength(2);
  }, 20_000);
});
