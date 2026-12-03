import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Db } from "../src/db/client";
import * as schema from "../src/db/schema";
import { companies, feedbackEvents, leads, leadTransitions } from "../src/db/schema";
import { TEST_URL, testDb } from "./helpers";

let shared: Db;
let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const FIRST_SEEN = new Date("2026-11-03T09:15:42.123Z");
const DECIDED = new Date("2026-11-20T08:00:00.456Z");
const CONTEXT = { status: "not_a_fit", statusReason: "manual", score: 42, fits: [] };

/** Runs the statements of the lead_lifecycle_manual migration file. */
async function runMigration() {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_lead_lifecycle_manual.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await db.execute(sql.raw(statement));
  }
}

/** A company with a lead in new and its first history row, as the start migration leaves it. */
async function lead(domain: string, manual?: { status: string; reason: string | null }) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: domain, firstSeenAt: FIRST_SEEN })
    .returning({ id: companies.id });
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, statusAt: FIRST_SEEN });
  await db
    .insert(leadTransitions)
    .values({ companyId: row.id, toStatus: "new", actor: "willy", at: FIRST_SEEN });
  if (manual) {
    await db.execute(sql`UPDATE leads
      SET manual_status = ${manual.status}, manual_reason = ${manual.reason},
        manual_status_at = ${DECIDED.toISOString()}::timestamptz
      WHERE company_id = ${row.id}`);
  }
  return row.id;
}

async function leadOf(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  if (!row) throw new Error("lead missing");
  return row;
}

const historyOf = (companyId: string) =>
  db
    .select()
    .from(leadTransitions)
    .where(eq(leadTransitions.companyId, companyId))
    .orderBy(asc(leadTransitions.at));

const SCRATCH = sql.identifier(`manual_migration_${process.pid}`);
const TABLES = ["companies", "leads", "lead_transitions", "feedback_events"].map((t) =>
  sql.identifier(t),
);

/** Copies of the tables the migration touches in a scratch schema, with the milestone-3 manual columns back on `leads`; `db` sees them first. */
beforeAll(async () => {
  shared = await testDb();
  await shared.execute(sql`DROP SCHEMA IF EXISTS ${SCRATCH} CASCADE`);
  await shared.execute(sql`CREATE SCHEMA ${SCRATCH}`);
  for (const table of TABLES) {
    await shared.execute(
      sql`CREATE TABLE ${SCRATCH}.${table} (LIKE public.${table} INCLUDING ALL)`,
    );
  }
  await shared.execute(sql`ALTER TABLE ${SCRATCH}.leads
    ADD COLUMN manual_status text,
    ADD COLUMN manual_reason text,
    ADD COLUMN manual_status_at timestamptz`);
  const client = postgres(TEST_URL, {
    onnotice: () => {},
    connection: { search_path: `manual_migration_${process.pid}, public` },
  });
  db = drizzle(client, { schema });
});

afterAll(async () => {
  await db.$client.end();
  await shared.execute(sql`DROP SCHEMA IF EXISTS ${SCRATCH} CASCADE`);
});

beforeEach(async () => {
  await db.execute(sql`TRUNCATE ${sql.join(TABLES, sql`, `)}`);
});

describe("lead_lifecycle_manual migration", () => {
  test("a manual not-a-fit lead becomes disqualified with its reason, its time and a user history row", async () => {
    const loman = await lead("loman.example", { status: "not_a_fit", reason: "too small" });
    const untouched = await lead("wagner.example");

    await runMigration();

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "disqualified",
        statusReason: null,
        statusAt: DECIDED,
        userActedAt: DECIDED,
      }),
    );
    const history = await historyOf(loman);
    expect(history.map((h) => [h.fromStatus, h.toStatus, h.actor, h.reason, h.at])).toEqual([
      [null, "new", "willy", null, FIRST_SEEN],
      ["new", "disqualified", "user", "too small", DECIDED],
    ]);
    expect(await leadOf(untouched)).toEqual(
      expect.objectContaining({
        status: "new",
        statusAt: FIRST_SEEN,
        userActedAt: null,
      }),
    );
    expect(await historyOf(untouched)).toHaveLength(1);
  });

  test("do not contact keeps its time", async () => {
    const loman = await lead("loman.example", { status: "do_not_contact", reason: null });

    await runMigration();

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "do_not_contact",
        statusAt: DECIDED,
        userActedAt: DECIDED,
      }),
    );
    expect((await historyOf(loman)).map((h) => [h.toStatus, h.actor, h.at])).toEqual([
      ["new", "willy", FIRST_SEEN],
      ["do_not_contact", "user", DECIDED],
    ]);
  });

  test("feedback kind not_a_fit becomes disqualified and an event's context JSON is unchanged", async () => {
    const loman = await lead("loman.example");
    await db.execute(sql`INSERT INTO feedback_events (company_id, kind, reason, context)
        VALUES
          (${loman}, 'not_a_fit', 'too small', ${JSON.stringify(CONTEXT)}::jsonb),
          (${loman}, 'clear_status', NULL, ${JSON.stringify(CONTEXT)}::jsonb)`);

    await runMigration();

    const events = await db
      .select({ kind: feedbackEvents.kind, context: feedbackEvents.context })
      .from(feedbackEvents)
      .orderBy(asc(feedbackEvents.kind));
    expect(events).toEqual([
      { kind: "clear_status", context: CONTEXT },
      { kind: "disqualified", context: CONTEXT },
    ]);
  });

  test("running it twice changes nothing more", async () => {
    const loman = await lead("loman.example", { status: "not_a_fit", reason: "too small" });
    await runMigration();
    const later = new Date("2026-11-25T08:00:00.000Z");
    await db
      .update(leads)
      .set({ status: "contacted", statusAt: later })
      .where(eq(leads.companyId, loman));

    await runMigration();

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "contacted",
        statusAt: later,
        userActedAt: DECIDED,
      }),
    );
    expect(await historyOf(loman)).toHaveLength(2);
  });
});
