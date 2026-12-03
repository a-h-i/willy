import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, leads, settings } from "../src/db/schema";
import { sweepLeadRanks } from "../src/leads/rank-sweep";
import { bumpRankEpoch, getRankEpoch } from "../src/settings/repo";
import { resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Runs the statements of the rank_epoch_m6 migration file. */
async function runMigration() {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_rank_epoch_m6.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await db.execute(sql.raw(statement));
  }
}

async function storedEpoch(): Promise<unknown> {
  const [row] = await db.select().from(settings).where(eq(settings.key, "rankEpoch"));
  return row?.value;
}

async function rankedLead(domain: string, rankedAt: Date) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: domain })
    .returning({ id: companies.id });
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, statusAt: rankedAt, score: 50, rankedAt });
  return row.id;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("rank_epoch_m6 migration", () => {
  test("after the migration's statement a lead ranked before it is refreshed by the rank sweep", async () => {
    const loman = await rankedLead("loman.example", new Date(Date.now() - 60_000));
    expect(await sweepLeadRanks(db, new Date())).toBe(0);

    await runMigration();

    const swept = new Date();
    expect(await sweepLeadRanks(db, swept)).toBe(1);
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, loman));
    expect(lead?.rankedAt).toEqual(swept);
  });

  test("an older stored epoch is replaced by the migration's time, written as bumpRankEpoch writes it", async () => {
    const before = new Date(Date.now() - 1_000);
    await bumpRankEpoch(db, new Date("2026-11-01T08:00:00.000Z"));

    await runMigration();

    const value = await storedEpoch();
    expect(typeof value).toBe("string");
    expect(value as string).toMatch(ISO_MS);
    const epoch = await getRankEpoch(db);
    expect(epoch?.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(epoch?.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  test("without a stored epoch the migration adds one", async () => {
    await runMigration();

    expect(await storedEpoch()).toMatch(ISO_MS);
  });
});
