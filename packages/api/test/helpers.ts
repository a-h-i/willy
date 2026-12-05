import { expect } from "bun:test";
import { join } from "node:path";
import {
  type BasePrompt,
  type Capability,
  type ClaimedJob,
  FitSnapshotSchema,
  type FitSnapshotV2,
  type IdentifyRequest,
  JOBS,
  type JobType,
  QUALIFY_PROMPT_VERSION,
  SESSION_HEADER,
} from "@willy/shared";
import { createLogger, type Logger, silentLogger } from "@willy/shared/log";
import { and, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { createApp } from "../src/app";
import { hashPassword, type PasswordCost, type PasswordWork } from "../src/auth/passwords";
import { hashToken, sessionCookieName } from "../src/auth/sessions";
import type { SignInThrottle } from "../src/auth/throttle";
import { lockCompany } from "../src/companies/lock";
import { type NatsConfig, webOrigin } from "../src/config";
import { createDb, type Db } from "../src/db/client";
import * as schema from "../src/db/schema";
import { companies, fits, services, sessions, users, workers } from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { type IssueRecorder, noIssues } from "../src/issues/record";
import { type AfterCommit, type AppliedJob, appliers, runAfterCommit } from "../src/jobs/appliers";
import { completeLeased } from "../src/jobs/complete-leased";
import { claimLeases, type DbOrTx, type Tx } from "../src/jobs/queue";
import { memoryBus } from "../src/live/publisher";
import { noRefreshPublisher, setRefreshPublisher } from "../src/live/touch";
import type { Actor } from "../src/offer/actor";
import { reevaluateRound } from "../src/reevaluation/loop";
import type { ObjectStore } from "../src/storage/store";
import { openSession } from "../src/workers/sessions";
import { createWorkerToken } from "../src/workers/tokens";

export const TEST_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy_test";

/** A qualify base prompt as a worker reports it. */
export const QUALIFY_PROMPT: BasePrompt = {
  task: "qualify",
  version: QUALIFY_PROMPT_VERSION,
  template: "Score {{company}} for {{service}}.",
};

/** An identify body for a worker with every lane and one lane off, reporting no prompts. */
export const IDENTIFY: IdentifyRequest = {
  protocolVersion: 2,
  buildVersion: "0.1.0",
  instance: "salesman-box:4242",
  capabilities: [
    "net",
    "tool:httpx",
    "job:ping",
    "job:qualify_fit",
    "llm:ollama:qwen3:14b",
    "cred:github",
  ],
  lanes: [
    {
      lane: "deterministic",
      limit: 10,
      capabilities: ["net", "tool:httpx", "job:ping", "job:qualify_fit"],
    },
    { lane: "local_llm", limit: 1, capabilities: ["llm:ollama:qwen3:14b"] },
    { lane: "remote_llm", limit: 0, capabilities: [] },
    { lane: "metered_api", limit: 4, capabilities: ["cred:github"] },
  ],
  prompts: [],
};

/** Collects the refresh requests published until `restore`. */
export function captureRefresh() {
  const bus = memoryBus();
  setRefreshPublisher(bus);
  return { messages: bus.messages, restore: () => setRefreshPublisher(noRefreshPublisher) };
}

/** A debug-level logger and the records written to it. */
export function captureLogs(level = "debug") {
  const lines: string[] = [];
  const logger = createLogger({ service: "willy-api", level, write: (l) => lines.push(l) });
  const records = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { logger, lines, records };
}

/** The applier of a job type as a `complete()` callback that logs to `logger`, records Issues to `issues` and collects its after-commit work into `committed`. */
export function applierOf(
  type: JobType,
  logger: Logger = silentLogger,
  issues: IssueRecorder = noIssues,
  committed: AfterCommit[] = [],
) {
  return (tx: Tx, job: AppliedJob, now: Date) =>
    appliers[type](tx, job, now, { logger, issues, afterCommit: (fn) => committed.push(fn) });
}

/** Completes a leased job as the route does, through `completeLeased` with its type's applier between `beforeApply` and `afterApply` inside the transaction, and runs the applier's after-commit work once it committed. */
export async function completeJob(
  db: Db,
  job: { id: string; type: string; leaseToken: string },
  result: unknown,
  opts: {
    now: Date;
    logger?: Logger;
    issues?: IssueRecorder;
    beforeApply?: (tx: Tx) => Promise<void>;
    afterApply?: (tx: Tx) => Promise<void>;
  },
) {
  const logger = opts.logger ?? silentLogger;
  const committed: AfterCommit[] = [];
  const applier = applierOf(job.type as JobType, logger, opts.issues, committed);
  const apply = async (tx: Tx, done: AppliedJob, now: Date) => {
    await opts.beforeApply?.(tx);
    await applier(tx, done, now);
    await opts.afterApply?.(tx);
  };
  const outcome = await completeLeased(
    db,
    job.id,
    job.leaseToken,
    result,
    apply,
    { now: opts.now },
    logger,
  );
  if (outcome === "ok") await runAfterCommit(committed, logger, db);
  return outcome;
}

type FitInsert = typeof fits.$inferInsert;

/** Inserts a fit with fixture defaults and a valid version 2 snapshot of its service as stored now; `snapshot` overrides snapshot fields, and `version: 1` writes a 6a snapshot without the options and prompt. */
export async function insertFit(
  db: DbOrTx,
  values: Partial<Omit<FitInsert, "snapshot">> & Pick<FitInsert, "companyId" | "serviceId">,
  snapshot: Partial<Omit<FitSnapshotV2, "version">> & { version?: 1 | 2 } = {},
) {
  const [service] = await db.select().from(services).where(eq(services.id, values.serviceId));
  if (!service) throw new Error(`service ${values.serviceId} not found`);
  const fit = {
    score: 72,
    rationale: [],
    disqualifiers: [],
    citations: [],
    ruleScore: 30,
    provider: "ollama",
    model: "qwen3:32b",
    fragments: [],
    promptVersion: "qualify-v2",
    ...values,
  };
  const { slug, name, pitch, priceNotes, targetSignals, disqualifiers } = service;
  const { priorityWeight, active, rules, llmThreshold } = service;
  const full = FitSnapshotSchema.parse({
    version: 2,
    trigger: "first",
    jobId: null,
    service: {
      ...{ slug, name, pitch, priceNotes, targetSignals, disqualifiers },
      ...{ priorityWeight, active, rules, llmThreshold },
    },
    dossier: null,
    ruleResult: null,
    llm: {
      provider: fit.provider,
      model: fit.model,
      fragments: fit.fragments,
      options: { temperature: 0, numCtx: 16384 },
    },
    lane: "local_llm",
    promptVersion: fit.promptVersion,
    promptHash: "0000000000000000",
    prompt: { system: "You judge.", user: "# Service", sha256: "0".repeat(64) },
    workerBuild: "0.1.0",
    apiBuild: "0.1.0",
    flagged: [],
    ...snapshot,
  });
  const [row] = await db
    .insert(fits)
    .values({ ...fit, snapshot: full })
    .returning();
  if (!row) throw new Error("fit not created");
  return row;
}

/** Asserts the service's fits hold one current fit, the one with the highest seq, and none superseded before it was made; returns them newest first. */
export async function expectOneCurrentFit(db: Db, companyId: string, serviceId: string) {
  const rows = await db
    .select()
    .from(fits)
    .where(and(eq(fits.companyId, companyId), eq(fits.serviceId, serviceId)))
    .orderBy(desc(fits.seq));
  expect(rows.filter((r) => r.supersededAt === null).map((r) => r.id)).toEqual(
    rows.slice(0, 1).map((r) => r.id),
  );
  for (const r of rows.slice(1)) {
    expect(r.supersededAt?.getTime()).toBeGreaterThanOrEqual(r.createdAt.getTime());
  }
  return rows;
}

/** The statements of the test database's sessions that wait on a lock. */
export async function lockWaiters(db: Db): Promise<string[]> {
  const rows = await db.execute<{ query: string }>(
    sql`SELECT query FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return rows.map((r) => r.query);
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

/** Waits for `applying`; fails at once with the outcome when `completing` settles first. */
export async function untilApplying(applying: Promise<void>, completing: Promise<unknown>) {
  await Promise.race([
    applying,
    completing.then((outcome) => {
      throw new Error(`completion ended before the applier: ${JSON.stringify(outcome)}`);
    }),
  ]);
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

/** Queues the crawl (`enrich_pages`) of the company with this domain as its flow step. */
export async function queueCrawl(db: Db, domain: string, now: Date): Promise<void> {
  const [company] = await db
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(eq(companies.domain, domain));
  if (!company) throw new Error(`no company ${domain}`);
  const payload = { domain, baseUrl: `https://${domain}/` };
  await db.transaction((tx) =>
    enqueueStep(tx, company, "enrich_pages", "enrich_pages", payload, now),
  );
}

/** Runs re-evaluation rounds at `now` until one passes no company, recording Issues to `issues`; returns the passes run. */
export async function drainReevaluations(
  db: Db,
  now: Date,
  issues: IssueRecorder = noIssues,
): Promise<number> {
  let passes = 0;
  for (;;) {
    const { passed } = await reevaluateRound(db, now, { logger: silentLogger, issues });
    if (passed === 0) return passes;
    passes += passed;
  }
}

/** Opens a session of the token that declares these capabilities and prompts. */
export async function sessionFor(
  db: Db,
  workerId: string,
  capabilities: Capability[],
  opts: { now?: Date; prompts?: BasePrompt[] } = {},
): Promise<{ id: string; prompts: BasePrompt[] }> {
  const prompts = opts.prompts ?? [];
  const identify = { ...IDENTIFY, capabilities, lanes: [], prompts };
  const opened = await openSession(db, workerId, identify, opts.now ?? new Date());
  if (opened === "revoked") throw new Error(`worker ${workerId} is revoked`);
  return { id: opened.id, prompts };
}

/** Leases jobs for a new session of the token that declares and wants these capabilities. */
export async function claimFor(
  db: Db,
  workerId: string,
  capabilities: Capability[],
  max = 1,
  leaseSeconds = 60,
  opts: { now?: Date; prompts?: BasePrompt[] } = {},
): Promise<ClaimedJob[]> {
  const session = await sessionFor(db, workerId, capabilities, opts);
  return (await claimLeases(db, session, capabilities, [], max, leaseSeconds, opts)).jobs;
}

/** A worker's HTTP calls with its token, under a session it identifies on first use. */
export function workerApi(
  app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  token: string,
  offer: { capabilities: Capability[]; prompts?: BasePrompt[] },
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
        prompts: offer.prompts ?? [],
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
    fail: (jobId: string, leaseToken: string, error: string, retryAt?: string) =>
      onJob(jobId, "fail", { leaseToken, error, retryAt }),
    release: (jobId: string, leaseToken: string, reason: string) =>
      onJob(jobId, "release", { leaseToken, reason }),
  };
}

/** Claims every queued `embed_texts` job as an embedding worker and completes it with `vectorOf` of each text; returns the jobs completed. */
export async function completeEmbeds(
  db: Db,
  vectorOf: (text: string) => number[] | null,
  opts: { now?: Date } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const [found] = await db
    .select({ id: workers.id })
    .from(workers)
    .where(eq(workers.name, "embedder"));
  const workerId = found?.id ?? (await createWorkerToken(db, "embedder")).id;
  const claimed = await claimFor(db, workerId, [...JOBS.embed_texts.requires], 100, 60, { now });
  let completed = 0;
  for (const job of claimed) {
    const { texts } = JOBS.embed_texts.payload.parse(job.payload);
    const outcome = await completeJob(db, job, { vectors: texts.map(vectorOf) }, { now });
    if (outcome === "ok") completed++;
  }
  return completed;
}

/** Opens a session at `now` of a worker that offers web search, so runs started within the day queue their `search` step. */
export async function webSearchOffered(db: Db, now: Date): Promise<void> {
  const [found] = await db
    .select({ id: workers.id })
    .from(workers)
    .where(eq(workers.name, "searcher"));
  const workerId = found?.id ?? (await createWorkerToken(db, "searcher")).id;
  await sessionFor(db, workerId, ["search:web"], { now });
}
