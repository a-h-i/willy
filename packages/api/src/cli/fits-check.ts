import { FitSnapshotSchema } from "@willy/shared";
import { sql } from "drizzle-orm";
import { loadConfig } from "../config";
import { createDb, type Db } from "../db/client";
import { fits } from "../db/schema";

export type SnapshotCheck = {
  total: number;
  byTrigger: Record<string, number>;
  failures: { id: string; path: string }[];
};

/** Parses every stored fit snapshot, in a read-only transaction, and reports the first failing path per fit. */
export function checkSnapshots(db: Db): Promise<SnapshotCheck> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    const rows = await tx.select({ id: fits.id, snapshot: fits.snapshot }).from(fits);
    const byTrigger: Record<string, number> = {};
    const failures: SnapshotCheck["failures"] = [];
    for (const row of rows) {
      const trigger = (row.snapshot as { trigger?: unknown } | null)?.trigger;
      const key = typeof trigger === "string" ? trigger : "(none)";
      byTrigger[key] = (byTrigger[key] ?? 0) + 1;
      const parsed = FitSnapshotSchema.safeParse(row.snapshot);
      if (!parsed.success) {
        failures.push({ id: row.id, path: parsed.error.issues[0]?.path.join(".") || "(root)" });
      }
    }
    return { total: rows.length, byTrigger, failures };
  });
}

if (import.meta.main) {
  const db = createDb(loadConfig().databaseUrl);
  const { total, byTrigger, failures } = await checkSnapshots(db);
  console.log(`${total} fits`);
  for (const [trigger, count] of Object.entries(byTrigger).sort()) {
    console.log(`  ${trigger}: ${count}`);
  }
  console.log(`${failures.length} snapshots do not parse`);
  for (const failure of failures) console.log(`  ${failure.id}: ${failure.path}`);
  process.exit(failures.length > 0 ? 1 : 0);
}
