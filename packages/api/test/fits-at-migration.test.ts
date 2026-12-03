import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { asc, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, reevaluations } from "../src/db/schema";
import type { Tx } from "../src/jobs/queue";
import { resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const t = new Date("2026-12-03T10:00:00.000Z");

/** Runs the statements of the fits_at migration file. */
async function runMigration(tx: Tx) {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_fits_at.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await tx.execute(sql.raw(statement));
  }
}

class RolledBack extends Error {}

/** Drops `reevaluations.fits_at`, runs `body` in that transaction, then rolls it back. */
async function beforeMigration(body: (tx: Tx) => Promise<void>) {
  const run = db.transaction(async (tx) => {
    await tx.execute(sql`ALTER TABLE reevaluations DROP COLUMN fits_at`);
    await body(tx);
    throw new RolledBack();
  });
  await expect(run).rejects.toBeInstanceOf(RolledBack);
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("fits_at migration", () => {
  test("an outstanding mark gets fits_at = requested; a settled one stays null", async () => {
    const rows = await db
      .insert(companies)
      .values([
        { domain: "loman.example", name: "Loman" },
        { domain: "biff.example", name: "Biff" },
      ])
      .returning({ id: companies.id, domain: companies.domain });
    const id = (domain: string) => rows.find((r) => r.domain === domain)?.id as string;

    await beforeMigration(async (tx) => {
      await tx.execute(sql`
        INSERT INTO reevaluations (company_id, requested, done, requested_at)
        VALUES (${id("loman.example")}, 5, 3, ${t.toISOString()}::timestamptz),
               (${id("biff.example")}, 4, 4, ${t.toISOString()}::timestamptz)`);

      await runMigration(tx);

      const marks = await tx
        .select({
          companyId: reevaluations.companyId,
          requested: reevaluations.requested,
          fitsAt: reevaluations.fitsAt,
        })
        .from(reevaluations)
        .orderBy(asc(reevaluations.requested));
      expect(marks).toEqual([
        { companyId: id("biff.example"), requested: 4, fitsAt: null },
        { companyId: id("loman.example"), requested: 5, fitsAt: 5 },
      ]);
    });
  });
});
