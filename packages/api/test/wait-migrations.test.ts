import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForMigrations } from "../src/deploy/migrations";
import { TEST_URL, testDb } from "./helpers";

const SHIPPED = join(import.meta.dir, "../drizzle");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** The shipped migrations plus one the database has not applied. */
function aheadOfTheDatabase(): string {
  const dir = mkdtempSync(join(tmpdir(), "willy-migrations-"));
  dirs.push(dir);
  cpSync(SHIPPED, dir, { recursive: true });
  const journalPath = join(dir, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const last = journal.entries[journal.entries.length - 1];
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: "9999_next" });
  writeFileSync(journalPath, JSON.stringify(journal));
  writeFileSync(join(dir, "9999_next.sql"), "SELECT 1;");
  return dir;
}

describe("waitForMigrations", () => {
  test("resolves at once when the database holds every shipped migration", async () => {
    await testDb();
    const started = performance.now();
    await waitForMigrations(TEST_URL, SHIPPED, { intervalMs: 50, timeoutMs: 5_000 });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("keeps waiting while the image ships a migration the database lacks", async () => {
    await testDb();
    await expect(
      waitForMigrations(TEST_URL, aheadOfTheDatabase(), { intervalMs: 50, timeoutMs: 400 }),
    ).rejects.toThrow("every migration");
  });

  test("keeps waiting on a database that was never migrated", async () => {
    const fresh = new URL(TEST_URL);
    fresh.pathname = "/postgres";
    await expect(
      waitForMigrations(fresh.toString(), SHIPPED, { intervalMs: 50, timeoutMs: 400 }),
    ).rejects.toThrow("every migration");
  });
});
