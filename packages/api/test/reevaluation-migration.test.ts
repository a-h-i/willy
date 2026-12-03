import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, fits, services } from "../src/db/schema";
import type { Tx } from "../src/jobs/queue";
import { ACTIVATED_AT, insertFit, resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const t = new Date("2026-11-20T08:00:00.000Z");

/** Runs the statements of the reevaluations migration file. */
async function runMigration(tx: Tx) {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_reevaluations.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await tx.execute(sql.raw(statement));
  }
}

class RolledBack extends Error {}

/** Drops `reevaluations` and `fits.merge_seq`, runs `body` in that transaction, then rolls it back. */
async function beforeMigration(body: (tx: Tx) => Promise<void>) {
  const run = db.transaction(async (tx) => {
    await tx.execute(sql`DROP TABLE reevaluations`);
    await tx.execute(sql`ALTER TABLE fits DROP COLUMN merge_seq`);
    await body(tx);
    throw new RolledBack();
  });
  await expect(run).rejects.toBeInstanceOf(RolledBack);
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("reevaluations migration", () => {
  test("current non-stale fits get their company's merge_seq; superseded and stale fits stay null", async () => {
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman Brothers", mergeSeq: 3 })
      .returning({ id: companies.id });
    if (!loman) throw new Error("company not created");
    const ids: Record<string, string> = {};
    for (const slug of ["current", "superseded", "stale"]) {
      const [service] = await db
        .insert(services)
        .values({
          slug,
          name: slug,
          pitch: "pitch",
          priorityWeight: 1,
          active: true,
          activatedAt: ACTIVATED_AT,
          rules: [],
          llmThreshold: 25,
        })
        .returning({ id: services.id });
      if (!service) throw new Error("service not created");
      const fit = await insertFit(db, {
        companyId: loman.id,
        serviceId: service.id,
        createdAt: t,
        supersededAt: slug === "superseded" ? t : null,
        staleAt: slug === "stale" ? t : null,
      });
      ids[slug] = fit.id;
    }

    await beforeMigration(async (tx) => {
      await runMigration(tx);

      const rows = await tx
        .select({ id: fits.id, mergeSeq: fits.mergeSeq })
        .from(fits)
        .where(eq(fits.companyId, loman.id))
        .orderBy(asc(fits.id));
      const bySlug = Object.fromEntries(
        Object.entries(ids).map(([slug, id]) => [slug, rows.find((r) => r.id === id)?.mergeSeq]),
      );
      expect(bySlug).toEqual({ current: 3, superseded: null, stale: null });
    });
  });
});
