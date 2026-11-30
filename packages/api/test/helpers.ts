import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createApp } from "../src/app";
import { createDb, type Db } from "../src/db/client";

const TEST_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy_test";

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
  await db.execute(sql`
    TRUNCATE TABLE ${sql.join(
      ["jobs", "services", "workers"].map((t) => sql.identifier(t)),
      sql`, `,
    )} CASCADE
  `);
}

export async function testApp(opts: { now?: () => Date } = {}) {
  const db = await testDb();
  await resetDb(db);
  return { app: createApp({ db, now: opts.now }), db };
}
