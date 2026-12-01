import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, feedbackEvents, leads, leadTransitions } from "../src/db/schema";
import { resetDb, testDb } from "./helpers";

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

/** Runs `body` with the milestone-3 manual columns back on `leads`, dropping them afterwards. */
async function withManualColumns(body: () => Promise<void>) {
  await db.execute(sql`ALTER TABLE leads
    ADD COLUMN IF NOT EXISTS manual_status text,
    ADD COLUMN IF NOT EXISTS manual_reason text,
    ADD COLUMN IF NOT EXISTS manual_status_at timestamptz`);
  try {
    await body();
  } finally {
    await db.execute(sql`ALTER TABLE leads
      DROP COLUMN IF EXISTS manual_status,
      DROP COLUMN IF EXISTS manual_reason,
      DROP COLUMN IF EXISTS manual_status_at`);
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

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("lead_lifecycle_manual migration", () => {
  test("a manual not-a-fit lead becomes disqualified with its reason, its time and a user history row", () =>
    withManualColumns(async () => {
      const loman = await lead("loman.example", { status: "not_a_fit", reason: "too small" });
      const untouched = await lead("wagner.example");

      await runMigration();

      expect(await leadOf(loman)).toMatchObject({
        status: "disqualified",
        statusReason: null,
        statusAt: DECIDED,
        userActedAt: DECIDED,
      });
      const history = await historyOf(loman);
      expect(history.map((h) => [h.fromStatus, h.toStatus, h.actor, h.reason, h.at])).toEqual([
        [null, "new", "willy", null, FIRST_SEEN],
        ["new", "disqualified", "user", "too small", DECIDED],
      ]);
      expect(await leadOf(untouched)).toMatchObject({
        status: "new",
        statusAt: FIRST_SEEN,
        userActedAt: null,
      });
      expect(await historyOf(untouched)).toHaveLength(1);
    }));

  test("do not contact keeps its time", () =>
    withManualColumns(async () => {
      const loman = await lead("loman.example", { status: "do_not_contact", reason: null });

      await runMigration();

      expect(await leadOf(loman)).toMatchObject({
        status: "do_not_contact",
        statusAt: DECIDED,
        userActedAt: DECIDED,
      });
      expect((await historyOf(loman)).map((h) => [h.toStatus, h.actor, h.at])).toEqual([
        ["new", "willy", FIRST_SEEN],
        ["do_not_contact", "user", DECIDED],
      ]);
    }));

  test("feedback kind not_a_fit becomes disqualified and an event's context JSON is unchanged", () =>
    withManualColumns(async () => {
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
    }));

  test("running it twice changes nothing more", () =>
    withManualColumns(async () => {
      const loman = await lead("loman.example", { status: "not_a_fit", reason: "too small" });
      await runMigration();
      const later = new Date("2026-11-25T08:00:00.000Z");
      await db
        .update(leads)
        .set({ status: "contacted", statusAt: later })
        .where(eq(leads.companyId, loman));

      await runMigration();

      expect(await leadOf(loman)).toMatchObject({
        status: "contacted",
        statusAt: later,
        userActedAt: DECIDED,
      });
      expect(await historyOf(loman)).toHaveLength(2);
    }));
});
