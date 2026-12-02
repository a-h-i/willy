import { join } from "node:path";
import type { BasePrompt, JobType } from "@willy/shared";
import { createLogger, type Logger, silentLogger } from "@willy/shared/log";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createApp } from "../src/app";
import type { PasswordCost, PasswordWork } from "../src/auth/passwords";
import type { SignInThrottle } from "../src/auth/throttle";
import { createDb, type Db } from "../src/db/client";
import type { IssueRecorder } from "../src/issues/record";
import { type AppliedJob, appliers } from "../src/jobs/appliers";
import type { Tx } from "../src/jobs/queue";

const TEST_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy_test";

/** A qualify base prompt as a worker reports it. */
export const QUALIFY_PROMPT: BasePrompt = {
  task: "qualify",
  version: "qualify-v2",
  template: "Score {{company}} for {{service}}.",
};

/** A debug-level logger and the records written to it. */
export function captureLogs(level = "debug") {
  const lines: string[] = [];
  const logger = createLogger({ service: "willy-api", level, write: (l) => lines.push(l) });
  const records = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { logger, lines, records };
}

/** The applier of a job type as a `complete()` callback that logs to `logger`. */
export function applierOf(type: JobType, logger: Logger = silentLogger) {
  return (tx: Tx, job: AppliedJob, now: Date) => appliers[type](tx, job, now, { logger });
}

/** The cheapest argon2 parameters, for tests. */
export const TEST_PASSWORD_COST: PasswordCost = { memoryCost: 8, timeCost: 1 };

let migrated: Promise<Db> | undefined;

export function testDb(): Promise<Db> {
  migrated ??= (async () => {
    const db = createDb(TEST_URL);
    await migrate(db, { migrationsFolder: join(import.meta.dir, "../drizzle") });
    return db;
  })();
  return migrated;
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

export async function testApp(
  opts: {
    now?: () => Date;
    allowedHosts?: string[];
    leaseSeconds?: number;
    logger?: Logger;
    issues?: IssueRecorder;
    metrics?: boolean;
    webOrigin?: string;
    setupCode?: string;
    passwords?: PasswordWork;
    throttle?: SignInThrottle;
  } = {},
) {
  const db = await testDb();
  await resetDb(db);
  return {
    app: createApp({
      db,
      now: opts.now,
      allowedHosts: opts.allowedHosts,
      leaseSeconds: opts.leaseSeconds,
      logger: opts.logger,
      issues: opts.issues,
      metrics: opts.metrics,
      webOrigin: opts.webOrigin,
      setupCode: opts.setupCode,
      passwordCost: TEST_PASSWORD_COST,
      passwords: opts.passwords,
      throttle: opts.throttle,
    }),
    db,
  };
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
