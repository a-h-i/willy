import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, leads, leadTransitions } from "../src/db/schema";
import { resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const FIRST_SEEN = "2026-11-03 09:15:42.123456+00";
const FIRST_SEEN_MS = new Date("2026-11-03T09:15:42.123Z");
const RANKED = new Date("2026-11-20T08:00:00Z");

/** Runs the statements of the lead_lifecycle_start migration file. */
async function runMigration() {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_lead_lifecycle_start.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await db.execute(sql.raw(statement));
  }
}

async function company(domain: string) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: domain, firstSeenAt: sql`${FIRST_SEEN}::timestamptz` })
    .returning({ id: companies.id });
  if (!row) throw new Error("company not created");
  return row.id;
}

async function leadOf(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  if (!row) throw new Error("lead missing");
  return row;
}

const historyOf = (companyId: string) =>
  db.select().from(leadTransitions).where(eq(leadTransitions.companyId, companyId));

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("lead_lifecycle_start migration", () => {
  test("a company without a lead gets one in new with a first history row at first_seen_at", async () => {
    const loman = await company("loman.example");

    await runMigration();

    expect(await leadOf(loman)).toMatchObject({
      status: "new",
      statusReason: null,
      statusAt: FIRST_SEEN_MS,
      userActedAt: null,
      rankedAt: null,
    });
    const history = await historyOf(loman);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      fromStatus: null,
      toStatus: "new",
      actor: "willy",
      reason: null,
      verdict: null,
      at: FIRST_SEEN_MS,
    });
  });

  test("an existing lead row ends with status_at equal to its company's first_seen_at in milliseconds and a null ranked_at", async () => {
    const loman = await company("loman.example");
    await db.insert(leads).values({
      companyId: loman,
      statusAt: RANKED,
      score: 72,
      rankedAt: RANKED,
      manualStatus: "not_a_fit",
      manualReason: "the woods are burning",
      manualStatusAt: RANKED,
    });

    await runMigration();

    expect(await leadOf(loman)).toMatchObject({
      status: "new",
      statusAt: FIRST_SEEN_MS,
      rankedAt: null,
      score: 72,
      manualStatus: "not_a_fit",
      manualReason: "the woods are burning",
      manualStatusAt: RANKED,
    });
    const [exact] = await db.execute<{ same: boolean }>(sql`
      SELECT l.status_at = date_trunc('milliseconds', c.first_seen_at) AS same
      FROM leads l JOIN companies c ON c.id = l.company_id`);
    expect(exact?.same).toBe(true);
    expect(await historyOf(loman)).toHaveLength(1);
  });

  test("running it twice changes nothing more", async () => {
    const loman = await company("loman.example");
    const biff = await company("biff.example");
    await db.insert(leads).values({ companyId: biff, statusAt: RANKED });
    await runMigration();
    await db
      .update(leads)
      .set({ status: "ready", statusAt: RANKED, rankedAt: RANKED })
      .where(eq(leads.companyId, biff));

    await runMigration();

    expect(await leadOf(biff)).toMatchObject({
      status: "ready",
      statusAt: RANKED,
      rankedAt: RANKED,
    });
    expect(await leadOf(loman)).toMatchObject({ status: "new", statusAt: FIRST_SEEN_MS });
    expect(await historyOf(biff)).toHaveLength(1);
    expect(await historyOf(loman)).toHaveLength(1);
  });
});
