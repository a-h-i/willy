import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { asc, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { services } from "../src/db/schema";
import { resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");

/** Runs the statements of the migration file whose name ends in `suffix`. */
async function runMigration(suffix = "_services_activated_backfill.sql") {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith(suffix));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await db.execute(sql.raw(statement));
  }
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("services_activated_backfill migration", () => {
  test("the backfill statement activates every existing service at its creation time", async () => {
    await db.insert(services).values([
      {
        slug: "loman-brothers",
        name: "Loman Brothers",
        pitch: "p",
        active: true,
        createdAt: new Date("2025-03-01T10:00:00.123Z"),
      },
      {
        slug: "wagner-co",
        name: "Wagner & Co",
        pitch: "p",
        active: false,
        createdAt: new Date("2025-06-15T08:30:00.456Z"),
      },
    ]);

    await runMigration();

    const rows = await db
      .select({ createdAt: services.createdAt, activatedAt: services.activatedAt })
      .from(services)
      .orderBy(asc(services.slug));
    expect(rows).toEqual([
      {
        createdAt: new Date("2025-03-01T10:00:00.123Z"),
        activatedAt: new Date("2025-03-01T10:00:00.123Z"),
      },
      {
        createdAt: new Date("2025-06-15T08:30:00.456Z"),
        activatedAt: new Date("2025-06-15T08:30:00.456Z"),
      },
    ]);
  });

  test("a creation time with microseconds is activated at its millisecond, never after it", async () => {
    await db.insert(services).values({
      slug: "loman-brothers",
      name: "Loman Brothers",
      pitch: "p",
      createdAt: sql`'2025-03-01 10:00:00.123789+00'::timestamptz`,
    });

    await runMigration();

    const [row] = await db.select({ activatedAt: services.activatedAt }).from(services);
    expect(row?.activatedAt).toEqual(new Date("2025-03-01T10:00:00.123Z"));
  });
});

describe("services_updated_by migration", () => {
  test("the updated_at migration keeps existing values at millisecond precision", async () => {
    await db.execute(sql`ALTER TABLE services DROP COLUMN updated_by, DROP COLUMN updated_via,
      ALTER COLUMN updated_at TYPE timestamptz`);
    await db.execute(sql`INSERT INTO services (slug, name, pitch, updated_at)
      VALUES ('loman-brothers', 'Loman Brothers', 'p', '2025-03-01 10:00:00.123789+00')`);

    await runMigration("_services_updated_by.sql");

    const [row] = await db.execute<{ whole: boolean; near: boolean }>(sql`SELECT
      updated_at = date_trunc('milliseconds', updated_at) AS whole,
      abs(extract(epoch FROM updated_at - '2025-03-01 10:00:00.123789+00')) < 0.001 AS near
      FROM services`);
    expect(row).toEqual({ whole: true, near: true });
  });
});
