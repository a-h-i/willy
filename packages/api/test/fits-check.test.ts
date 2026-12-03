import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { checkSnapshots } from "../src/cli/fits-check";
import type { Db } from "../src/db/client";
import { companies, fits, services } from "../src/db/schema";
import { insertFit, resetDb, testDb } from "./helpers";

let db: Db;

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("checkSnapshots", () => {
  test("the check counts version 1 and version 2 fits by trigger and reports a snapshot that does not parse with its path, and writes nothing", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning({ id: companies.id });
    const [service] = await db
      .insert(services)
      .values({ slug: "mail", name: "Mail", pitch: "p", priorityWeight: 1, llmThreshold: 25 })
      .returning({ id: services.id });
    if (!company || !service) throw new Error("fixture");
    const ids = { companyId: company.id, serviceId: service.id };
    const gone = { supersededAt: new Date("2026-11-20T08:00:00Z") };
    await insertFit(db, { ...ids, ...gone }, { trigger: "first" });
    await insertFit(db, { ...ids, ...gone }, { trigger: "first" });
    await insertFit(db, { ...ids, ...gone }, { trigger: "signal_flagged", version: 1 });
    const bad = await insertFit(db, ids);
    await db
      .update(fits)
      .set({ snapshot: sql`jsonb_set(${fits.snapshot}, '{lane}', '"carrier_pigeon"')` })
      .where(eq(fits.id, bad.id));

    const before = await db.select().from(fits);
    let readOnly = "";
    const watching = {
      transaction: (fn: Parameters<Db["transaction"]>[0]) =>
        db.transaction(async (tx) => {
          const out = await fn(tx);
          const [row] = await tx.execute<{ transaction_read_only: string }>(
            sql`SHOW transaction_read_only`,
          );
          readOnly = row?.transaction_read_only ?? "";
          return out;
        }),
    } as unknown as Db;
    const result = await checkSnapshots(watching);
    expect(readOnly).toBe("on");

    expect(result.total).toBe(4);
    expect(result.byTrigger).toEqual({ first: 3, signal_flagged: 1 });
    expect(result.failures).toEqual([{ id: bad.id, path: "lane" }]);
    expect(await db.select().from(fits)).toEqual(before);
  });

  test("a snapshot that is not an object fails at the root and counts under no trigger", async () => {
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning({ id: companies.id });
    const [service] = await db
      .insert(services)
      .values({ slug: "mail", name: "Mail", pitch: "p", priorityWeight: 1, llmThreshold: 25 })
      .returning({ id: services.id });
    if (!company || !service) throw new Error("fixture");
    const fit = await insertFit(db, { companyId: company.id, serviceId: service.id });
    await db.update(fits).set({ snapshot: sql`'"oops"'::jsonb` }).where(eq(fits.id, fit.id));
    const result = await checkSnapshots(db);
    expect(result.byTrigger).toEqual({ "(none)": 1 });
    expect(result.failures).toEqual([{ id: fit.id, path: "(root)" }]);
  });
});
