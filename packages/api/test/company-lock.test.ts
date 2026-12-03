import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import { companies, enrichSteps, signals } from "../src/db/schema";
import { heldTransaction, lockWaits, resetDb, testDb, whileCompanyHeld } from "./helpers";

let db: Db;
const now = new Date("2026-12-01T10:00:00Z");

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

async function company(domain = "loman.example"): Promise<string> {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company insert returned no row");
  return row.id;
}

describe("lockCompany", () => {
  test("lockCompany returns false for a missing company", async () => {
    const locked = await db.transaction((tx) => lockCompany(tx, crypto.randomUUID()));
    expect(locked).toBe(false);
  });

  test("with skipLocked it returns false while another transaction holds the company, and true once released", async () => {
    const id = await company();
    const held = await heldTransaction(db, (tx) => lockCompany(tx, id));
    const whileHeld = await db.transaction((tx) => lockCompany(tx, id, { skipLocked: true }));
    held.release();
    await held.done;
    const afterRelease = await db.transaction((tx) => lockCompany(tx, id, { skipLocked: true }));
    expect(whileHeld).toBe(false);
    expect(afterRelease).toBe(true);
  });

  test("a row inserted with a foreign key to the company commits while lockCompany holds it", async () => {
    const id = await company();
    await whileCompanyHeld(db, id, () =>
      db.transaction(async (tx) => {
        await tx.insert(enrichSteps).values({ companyId: id, step: "dns", completedAt: now });
        await tx.insert(signals).values({
          companyId: id,
          step: "dns",
          type: "mx_provider",
          value: { provider: "Google" },
          url: "https://loman.example",
          strength: "medium",
          key: "mx_provider:google",
        });
      }),
    );
    expect(await db.select().from(enrichSteps).where(eq(enrichSteps.companyId, id))).toHaveLength(
      1,
    );
    expect(await db.select().from(signals).where(eq(signals.companyId, id))).toHaveLength(1);
  });

  test("lockCompany waits for another lockCompany", async () => {
    const id = await company();
    const held = await heldTransaction(db, (tx) => lockCompany(tx, id));
    let settled = false;
    const pending = db.transaction((tx) => lockCompany(tx, id));
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await lockWaits(db, 1, pending);
    expect(settled).toBe(false);
    held.release();
    await held.done;
    expect(await pending).toBe(true);
  });
});
