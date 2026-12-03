import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { flowRuns } from "../src/db/schema";
import type { Tx } from "../src/jobs/queue";
import { resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const STARTED = new Date("2026-11-20T08:00:00.123Z");

/** Runs the statements of the flow_runs migration file. */
async function runMigration(tx: Tx) {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_flow_runs.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await tx.execute(sql.raw(statement));
  }
}

class RolledBack extends Error {}

/** Puts `companies.flows_run_at` back in place of `flow_runs`, runs `body` in that transaction, then rolls it back. */
async function beforeMigration(body: (tx: Tx) => Promise<void>) {
  const run = db.transaction(async (tx) => {
    await tx.execute(sql`DROP TABLE flow_runs`);
    await tx.execute(
      sql`ALTER TABLE companies ADD COLUMN flows_run_at timestamp (3) with time zone`,
    );
    await body(tx);
    throw new RolledBack();
  });
  await expect(run).rejects.toBeInstanceOf(RolledBack);
}

async function seedCompany(tx: Tx, domain: string, flowsRunAt: Date | null) {
  const [row] = await tx.execute<{ id: string }>(sql`
    INSERT INTO companies (domain, name, flows_run_at)
    VALUES (${domain}, ${domain},
      ${flowsRunAt ? sql`${flowsRunAt.toISOString()}::timestamptz` : sql`NULL`})
    RETURNING id`);
  if (!row) throw new Error("company not created");
  return row.id;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("flow_runs migration", () => {
  test("companies with flows_run_at get a flow_runs row at that time, and companies without none", async () => {
    await beforeMigration(async (tx) => {
      const loman = await seedCompany(tx, "loman.example", STARTED);
      await seedCompany(tx, "biff.example", null);

      await runMigration(tx);

      const runs = await tx.select().from(flowRuns);
      expect(runs).toEqual([{ companyId: loman, startedAt: STARTED }]);
    });
  });
});
