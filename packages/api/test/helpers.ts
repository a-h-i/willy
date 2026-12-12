import { join } from "node:path";
import type { Capability } from "@willy/shared";
import {
  type ClaimedJob,
  ENGINE_PROTOCOL_VERSION,
  type IdentifyRequest,
  SESSION_HEADER,
  type ToolDeclaration,
} from "@willy/shared/engine";
import { createLogger, type Logger } from "@willy/shared/log";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { createApp } from "../src/app";
import type { AppOidc } from "../src/auth/oidc";
import { hashPassword, type PasswordCost, type PasswordWork } from "../src/auth/passwords";
import { hashToken, sessionCookieName } from "../src/auth/sessions";
import type { SignInThrottle } from "../src/auth/throttle";
import { lockCompany } from "../src/companies/lock";
import { type NatsConfig, webOrigin } from "../src/config";
import { createDb, type Db } from "../src/db/client";
import * as schema from "../src/db/schema";
import { services, sessions, users } from "../src/db/schema";
import type { IssueRecorder } from "../src/issues/record";
import { claimLeases, type Tx } from "../src/jobs/queue";
import { memoryBus } from "../src/live/publisher";
import {
  type Broadcast,
  noBroadcastPublisher,
  noRefreshPublisher,
  setBroadcastPublisher,
  setRefreshPublisher,
} from "../src/live/touch";
import type { Actor } from "../src/offer/actor";
import type { ObjectStore } from "../src/storage/store";
import { openSession } from "../src/workers/sessions";

export const TEST_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy_test";

/** A deterministic tool declaration named by its `tool:<name>` capability. */
export const declarationFor = (capability: Capability, sideEffect = false): ToolDeclaration => ({
  name: capability.slice("tool:".length),
  version: "1.0.0",
  description: "A test tool.",
  inputSchema: { type: "object" },
  sideEffect,
  lane: "deterministic",
});

/** The declarations an identify needs for the `tool:*` capabilities it offers, side-effecting for those in `sideEffect`. */
export const toolsFor = (
  capabilities: Capability[],
  sideEffect: Capability[] = [],
): ToolDeclaration[] =>
  capabilities
    .filter((c) => c.startsWith("tool:"))
    .map((c) => declarationFor(c, sideEffect.includes(c)));

/** An identify body for a worker with every lane and one lane off, declaring the httpx tool. */
export const IDENTIFY: IdentifyRequest = {
  protocolVersion: ENGINE_PROTOCOL_VERSION,
  buildVersion: "0.1.0",
  instance: "salesman-box:4242",
  capabilities: ["net", "tool:httpx", "job:ping", "llm:ollama:qwen3:14b", "cred:github"],
  lanes: [
    { lane: "deterministic", limit: 10, capabilities: ["net", "tool:httpx", "job:ping"] },
    { lane: "local_llm", limit: 1, capabilities: ["llm:ollama:qwen3:14b"] },
    { lane: "remote_llm", limit: 0, capabilities: [] },
    { lane: "metered_api", limit: 4, capabilities: ["cred:github"] },
  ],
  tools: [declarationFor("tool:httpx")],
};

/** Collects the refresh requests published until `restore`. */
export function captureRefresh() {
  const bus = memoryBus();
  setRefreshPublisher(bus);
  return { messages: bus.messages, restore: () => setRefreshPublisher(noRefreshPublisher) };
}

/** Collects the broadcasts published until `restore`. */
export function captureBroadcasts() {
  const messages: Broadcast[] = [];
  setBroadcastPublisher({ publish: (batch) => void messages.push(...batch) });
  return { messages, restore: () => setBroadcastPublisher(noBroadcastPublisher) };
}

/** A debug-level logger and the records written to it. */
export function captureLogs(level = "debug") {
  const lines: string[] = [];
  const logger = createLogger({ service: "willy-api", level, write: (l) => lines.push(l) });
  const records = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { logger, lines, records };
}

/** When fixture services were first activated. */
export const ACTIVATED_AT = new Date("2026-01-01T00:00:00Z");

/** Columns of a service that was activated, for direct inserts. */
export const ACTIVATED = { active: true, activatedAt: ACTIVATED_AT } as const;

/** The cheapest argon2 parameters, for tests. */
export const TEST_PASSWORD_COST: PasswordCost = { memoryCost: 8, timeCost: 1 };

let migrated: Promise<Db> | undefined;

const TEST_DB_LOCK = 5_827_301;

/** Holds a session advisory lock until the process exits, so test processes sharing one database run one at a time. */
const holder = postgres(TEST_URL, { max: 1, onnotice: () => {} });
await holder`SELECT pg_advisory_lock(${TEST_DB_LOCK})`;

export function testDb(): Promise<Db> {
  migrated ??= (async () => {
    const db = createDb(TEST_URL);
    await migrate(db, { migrationsFolder: join(import.meta.dir, "../drizzle") });
    return db;
  })();
  return migrated;
}

/** A test database whose `count()` is the statements run on it since the last `reset()`. */
export async function countingDb() {
  await testDb();
  let statements = 0;
  const db = drizzle(postgres(TEST_URL, { max: 1, onnotice: () => {} }), {
    schema,
    logger: {
      logQuery: () => {
        statements += 1;
      },
    },
  }) as unknown as Db;
  return {
    db,
    count: () => statements,
    reset: () => {
      statements = 0;
    },
    close: () => db.$client.end(),
  };
}

/** A database handle whose pool is already closed, so every query fails. */
export async function closedDb(): Promise<Db> {
  const db = createDb(TEST_URL);
  await db.$client.end();
  return db;
}

export async function resetDb(db: Db): Promise<void> {
  const tables = await db.execute<{ tablename: string }>(
    sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
  );
  if (tables.length === 0) return;
  await db.execute(sql`
    TRUNCATE TABLE ${sql.join(
      tables.map((t) => sql.identifier(t.tablename)),
      sql`, `,
    )} RESTART IDENTITY CASCADE
  `);
}

/** The user `testApp` signs in. */
export const TEST_USER = { name: "Linda Loman", email: "linda@loman.example" };
const TEST_USER_ID = "00000000-0000-4000-8000-00000000a11d";
const TEST_TOKEN = "linda-loman-test-session-token";
const FAR = new Date("9999-12-31T00:00:00Z");

let testPasswordHash: Promise<string> | undefined;

/** Inserts a user with a session that neither expires nor refreshes. */
async function addUser(
  db: Db,
  user: { id?: string; name: string; email: string },
  token: string,
): Promise<{ id: string; name: string }> {
  testPasswordHash ??= hashPassword("attention must be paid", TEST_PASSWORD_COST);
  const [row] = await db
    .insert(users)
    .values({ ...user, passwordHash: await testPasswordHash, createdAt: new Date() })
    .returning({ id: users.id, name: users.name });
  if (!row) throw new Error("user insert returned no row");
  await db.insert(sessions).values({
    tokenHash: hashToken(token),
    userId: row.id,
    createdAt: FAR,
    lastSeenAt: FAR,
    expiresAt: FAR,
  });
  return row;
}

/** Seeds `TEST_USER` and the session `testApp`'s `app` sends; call it again after `resetDb`. */
export const seedUser = (db: Db) => addUser(db, { id: TEST_USER_ID, ...TEST_USER }, TEST_TOKEN);

/** `TEST_USER` writing through the web, seeded when the database has no such user. */
export async function webActor(db: Db): Promise<Actor> {
  const [found] = await db.select({ id: users.id }).from(users).where(eq(users.id, TEST_USER_ID));
  return { userId: found?.id ?? (await seedUser(db)).id, via: "web" };
}

/** The service's `updatedAt`, as an edit's `basedOn`. */
export async function serviceStamp(db: Db, slug: string): Promise<string> {
  const [row] = await db.select().from(services).where(eq(services.slug, slug));
  if (!row) throw new Error(`service ${slug} not found`);
  return row.updatedAt.toISOString();
}

type App = ReturnType<typeof createApp>;

/** The app whose `request` sends `cookie` unless the request sets its own. */
function withCookie(app: App, cookie: string): App {
  const request: App["request"] = (input, init, ...rest) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, key) => {
      headers.set(key, value);
    });
    if (!headers.has("cookie")) headers.set("cookie", cookie);
    return app.request(input, { ...init, headers }, ...rest);
  };
  return Object.assign(Object.create(app) as App, { request });
}

/** An app over a reset database with `TEST_USER` signed in: `app` sends the session cookie, `anon` is the bare app. */
export async function testApp(
  opts: {
    now?: () => Date;
    allowedHosts?: string[];
    leaseSeconds?: number;
    heartbeatSeconds?: number;
    logger?: Logger;
    issues?: IssueRecorder;
    metrics?: boolean;
    webOrigin?: string;
    setupCode?: string;
    passwords?: PasswordWork;
    throttle?: SignInThrottle;
    storage?: ObjectStore | null;
    nats?: NatsConfig | null;
    passwordLogin?: boolean;
    oidc?: AppOidc | null;
  } = {},
) {
  const db = await testDb();
  await resetDb(db);
  const user = await seedUser(db);
  const anon = createApp({
    db,
    now: opts.now,
    allowedHosts: opts.allowedHosts,
    leaseSeconds: opts.leaseSeconds,
    heartbeatSeconds: opts.heartbeatSeconds,
    logger: opts.logger,
    issues: opts.issues,
    metrics: opts.metrics,
    webOrigin: opts.webOrigin,
    setupCode: opts.setupCode,
    passwordCost: TEST_PASSWORD_COST,
    passwords: opts.passwords,
    throttle: opts.throttle,
    storage: opts.storage,
    nats: opts.nats,
    passwordLogin: opts.passwordLogin,
    oidc: opts.oidc,
  });
  const cookieName = sessionCookieName((opts.webOrigin ?? webOrigin()).startsWith("https:"));
  const cookieFor = (token: string) => `${cookieName}=${token}`;
  const signIn = async (name: string, email: string) => {
    const token = crypto.randomUUID();
    const other = await addUser(db, { name, email }, token);
    return { user: other, request: withCookie(anon, cookieFor(token)).request };
  };
  return { app: withCookie(anon, cookieFor(TEST_TOKEN)), anon, db, user, signIn };
}

/** Resolves once `count` sessions of the test database wait on a lock, or as soon as `done` settles. */
export async function lockWaits(db: Db, count: number, done?: Promise<unknown>): Promise<void> {
  let settled = false;
  done?.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const [row] = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (settled || (row?.n ?? 0) >= count) return;
    await Bun.sleep(10);
  }
  throw new Error(`fewer than ${count} sessions waiting on a lock`);
}

/** A transaction that runs `hold`, then stays open until `release` is called. */
export async function heldTransaction(
  db: Db,
  hold: (tx: Tx) => Promise<unknown>,
): Promise<{ release: () => void; done: Promise<void> }> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = () => {};
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  const done = db.transaction(async (tx) => {
    await hold(tx);
    held();
    await gate;
  });
  await Promise.race([holding, done]);
  return { release, done };
}

/** Runs `act` while another transaction holds `lockCompany` on the company; fails unless `act` settles within 2 000 ms. */
export async function whileCompanyHeld(
  db: Db,
  companyId: string,
  act: () => Promise<unknown>,
): Promise<void> {
  const held = await heldTransaction(db, async (tx) => {
    if (!(await lockCompany(tx, companyId))) throw new Error(`no company ${companyId} to hold`);
  });
  const acting = act();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("act did not settle within 2000 ms while the company was held")),
      2_000,
    );
  });
  try {
    await Promise.race([acting, timeout]);
  } finally {
    clearTimeout(timer);
    held.release();
    await held.done;
    await acting.catch(() => {});
  }
}

/** Opens a session of the token that declares these capabilities. */
export async function sessionFor(
  db: Db,
  workerId: string,
  capabilities: Capability[],
  opts: { now?: Date } = {},
): Promise<{ id: string }> {
  const identify = { ...IDENTIFY, capabilities, lanes: [], tools: toolsFor(capabilities) };
  const opened = await openSession(db, workerId, identify, opts.now ?? new Date());
  if (opened === "revoked") throw new Error(`worker ${workerId} is revoked`);
  return { id: opened.id };
}

/** Leases jobs for a new session of the token that declares and wants these capabilities. */
export async function claimFor(
  db: Db,
  workerId: string,
  capabilities: Capability[],
  max = 1,
  leaseSeconds = 60,
  opts: { now?: Date } = {},
): Promise<ClaimedJob[]> {
  const session = await sessionFor(db, workerId, capabilities, opts);
  return claimLeases(db, session, capabilities, [], max, leaseSeconds, opts);
}

/** A worker's HTTP calls with its token, under a session it identifies on first use. */
export function workerApi(
  app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  token: string,
  offer: { capabilities: Capability[]; sideEffect?: Capability[] },
) {
  const send = (path: string, init: { method?: string; body?: unknown; session?: string }) =>
    Promise.resolve(
      app.request(path, {
        method: init.method ?? "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          ...(init.session === undefined ? {} : { [SESSION_HEADER]: init.session }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
    );
  let session: Promise<string> | undefined;
  const sessionId = () => {
    session ??= send("/workers/session", {
      body: {
        ...IDENTIFY,
        capabilities: offer.capabilities,
        lanes: [],
        tools: toolsFor(offer.capabilities, offer.sideEffect),
      },
    }).then(async (res) =>
      res.status === 201
        ? ((await res.json()) as { sessionId: string }).sessionId
        : crypto.randomUUID(),
    );
    return session;
  };
  const onSession = async (suffix: string, body?: unknown) =>
    send(`/workers/session/${await sessionId()}${suffix}`, { body });
  const onJob = async (jobId: string, action: string, body: unknown) =>
    send(`/jobs/${jobId}/${action}`, { body, session: await sessionId() });
  return {
    sessionId,
    claim: (max = 1, waitSeconds = 0) =>
      onSession("/claim", { want: offer.capabilities, with: [], max, waitSeconds }),
    heartbeat: () => onSession("/heartbeat"),
    report: (body: unknown) => onSession("/report", body),
    complete: (jobId: string, leaseToken: string, result: unknown) =>
      onJob(jobId, "complete", { leaseToken, result }),
    fail: (jobId: string, leaseToken: string, error: string, retryAt?: string, final?: boolean) =>
      onJob(jobId, "fail", { leaseToken, error, retryAt, final }),
    release: (jobId: string, leaseToken: string, reason: string) =>
      onJob(jobId, "release", { leaseToken, reason }),
  };
}
