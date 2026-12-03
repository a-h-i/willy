import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { jobs } from "../src/db/schema";
import { lockFitJobs } from "../src/qualify/enqueue";
import { heldTransaction, lockWaits, resetDb, testDb } from "./helpers";

let db: Db;
const companyId = "11111111-1111-4111-8111-111111111111";
const LOW_ID = "00000000-0000-4000-8000-000000000001";
const HIGH_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

async function fitJob(id: string, serviceId: string) {
  await db.insert(jobs).values({
    id,
    type: "qualify_fit",
    payload: { serviceId },
    status: "queued",
    maxAttempts: 3,
    idempotencyKey: `fit:${companyId}:${serviceId}`,
    companyId,
  });
}

async function lockedElsewhere(id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.id, id))
      .for("update", { skipLocked: true });
    return rows.length === 0;
  });
}

describe("lockFitJobs", () => {
  test("locks fit jobs in id order, as the claim's hash write and the heartbeat do", async () => {
    await fitJob(LOW_ID, "svc-b");
    await fitJob(HIGH_ID, "svc-a");
    const held = await heldTransaction(db, (tx) =>
      tx.select().from(jobs).where(eq(jobs.id, LOW_ID)).for("update"),
    );
    const pending = db.transaction((tx) => lockFitJobs(tx, companyId, ["svc-a", "svc-b"]));
    await lockWaits(db, 1, pending);
    const highLockedFirst = await lockedElsewhere(HIGH_ID);
    held.release();
    await held.done;
    await pending;
    expect(highLockedFirst).toBe(false);
  });
});
