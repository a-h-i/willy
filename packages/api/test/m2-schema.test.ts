import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { companies } from "../src/db/schema";
import { resetDb, testDb } from "./helpers";

describe("m2 schema", () => {
  test("migrations apply and reset covers the new tables", async () => {
    const db = await testDb();
    await db.insert(companies).values({ domain: "acme.test", name: "Acme" });
    await resetDb(db);
    const [row] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM companies`);
    expect(row?.n).toBe(0);
  });
});
