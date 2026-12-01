import { join } from "node:path";
import type { BasePrompt } from "@willy/shared";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createApp } from "../src/app";
import { createDb, type Db } from "../src/db/client";

const TEST_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy_test";

/** A qualify base prompt as a worker reports it. */
export const QUALIFY_PROMPT: BasePrompt = {
  task: "qualify",
  version: "qualify-v2",
  template: "Score {{company}} for {{service}}.",
};

let migrated: Promise<Db> | undefined;

export function testDb(): Promise<Db> {
  migrated ??= (async () => {
    const db = createDb(TEST_URL);
    await migrate(db, { migrationsFolder: join(import.meta.dir, "../drizzle") });
    return db;
  })();
  return migrated;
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
  opts: { now?: () => Date; allowedHosts?: string[]; leaseSeconds?: number } = {},
) {
  const db = await testDb();
  await resetDb(db);
  return {
    app: createApp({
      db,
      now: opts.now,
      allowedHosts: opts.allowedHosts,
      leaseSeconds: opts.leaseSeconds,
    }),
    db,
  };
}
