import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { and, eq, isNull } from "drizzle-orm";
import { loadConfig } from "./config";
import { createDb, type Db } from "./db/client";
import { workers } from "./db/schema";
import { authenticateWorker, createWorkerToken, revokeWorker } from "./workers/tokens";

const LOCAL_NAME = "local";
const TOKEN_KEY = "WILLY_WORKER_TOKEN";

function readStoredToken(envFile: string): string | undefined {
  if (!existsSync(envFile)) return undefined;
  const line = readFileSync(envFile, "utf8")
    .split("\n")
    .find((l) => l.startsWith(`${TOKEN_KEY}=`));
  return line?.slice(TOKEN_KEY.length + 1).trim() || undefined;
}

function storeToken(envFile: string, token: string): void {
  const kept = existsSync(envFile)
    ? readFileSync(envFile, "utf8")
        .split("\n")
        .filter((l) => l !== "" && !l.startsWith(`${TOKEN_KEY}=`))
    : [];
  writeFileSync(envFile, `${[...kept, `${TOKEN_KEY}=${token}`].join("\n")}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
}

/** Returns the token of the `local` worker, creating the worker and saving the token to envFile when the stored one no longer authenticates. */
export async function ensureLocalWorkerToken(db: Db, envFile: string): Promise<string> {
  const stored = readStoredToken(envFile);
  if (stored) {
    const worker = await authenticateWorker(db, stored);
    if (worker?.name === LOCAL_NAME) return stored;
  }
  const active = await db
    .select({ id: workers.id })
    .from(workers)
    .where(and(eq(workers.name, LOCAL_NAME), isNull(workers.revokedAt)));
  for (const { id } of active) await revokeWorker(db, id, new Date());
  const { token } = await createWorkerToken(db, LOCAL_NAME);
  storeToken(envFile, token);
  return token;
}

if (import.meta.main) {
  const envFile = process.argv[2] ?? ".env.local";
  const db = createDb(loadConfig().databaseUrl);
  await ensureLocalWorkerToken(db, envFile);
  process.exit(0);
}
