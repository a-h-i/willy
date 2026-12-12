import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";

/** Resolves once the database at `url` holds every migration in `folder`; rejects after `timeoutMs`. */
export async function waitForMigrations(
  url: string,
  folder: string,
  opts: { intervalMs?: number; timeoutMs?: number; onWait?: (reason: string) => void } = {},
): Promise<void> {
  const intervalMs = opts.intervalMs ?? 2_000;
  const deadline = performance.now() + (opts.timeoutMs ?? Number.POSITIVE_INFINITY);
  const latest = Math.max(
    ...readMigrationFiles({ migrationsFolder: folder }).map((m) => m.folderMillis),
  );
  const sql = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 10 });
  try {
    let said = "";
    while (true) {
      const { applied, reason } = await sql<{ latest: string | null }[]>`
        SELECT max(created_at)::text AS latest FROM drizzle.__drizzle_migrations`
        .then((rows) => ({ applied: Number(rows[0]?.latest ?? 0), reason: "migrations pending" }))
        .catch((err: { code?: string }) => ({
          applied: 0,
          reason: `database: ${err.code ?? "error"}`,
        }));
      if (applied >= latest) return;
      if (performance.now() + intervalMs > deadline) {
        throw new Error("the database does not hold every migration of this image yet");
      }
      if (reason !== said) opts.onWait?.(reason);
      said = reason;
      await Bun.sleep(intervalMs);
    }
  } finally {
    await sql.end();
  }
}
