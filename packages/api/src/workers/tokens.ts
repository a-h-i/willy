import type { WorkerInfo, WorkerTokenCreated } from "@willy/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { workers } from "../db/schema";

export interface AuthenticatedWorker {
  id: string;
  name: string;
}

/** Thrown when a worker with the requested name already exists. */
export class WorkerNameTakenError extends Error {
  constructor(name: string) {
    super(`worker name already taken: ${name}`);
    this.name = "WorkerNameTakenError";
  }
}

const TOKEN_PREFIX = "wly_";

function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return TOKEN_PREFIX + Buffer.from(bytes).toString("base64url");
}

function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

function isNameConflict(err: unknown): boolean {
  const cause = err instanceof Error ? (err.cause ?? err) : err;
  const pg = cause as { code?: string; constraint_name?: string };
  return pg.code === "23505" && pg.constraint_name === "workers_name_unique";
}

/** Creates a worker and returns its plaintext token; only the token's SHA-256 is stored. */
export async function createWorkerToken(db: Db, name: string): Promise<WorkerTokenCreated> {
  const token = generateToken();
  try {
    const [row] = await db
      .insert(workers)
      .values({ name, tokenHash: hashToken(token) })
      .returning({ id: workers.id, name: workers.name, createdAt: workers.createdAt });
    if (!row) throw new Error("worker insert returned no row");
    return { id: row.id, name: row.name, token, createdAt: row.createdAt.toISOString() };
  } catch (err) {
    if (isNameConflict(err)) throw new WorkerNameTakenError(name);
    throw err;
  }
}

/** Returns the active worker owning the token and records it as seen, or null. */
export async function authenticateWorker(
  db: Db,
  token: string,
): Promise<AuthenticatedWorker | null> {
  const [row] = await db
    .update(workers)
    .set({ lastSeenAt: sql`now()` })
    .where(and(eq(workers.tokenHash, hashToken(token)), isNull(workers.revokedAt)))
    .returning({ id: workers.id, name: workers.name });
  return row ?? null;
}

/** Revokes the worker, keeping the first revocation time; false when it does not exist. */
export async function revokeWorker(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(workers)
    .set({ revokedAt: sql`coalesce(${workers.revokedAt}, now())` })
    .where(eq(workers.id, id))
    .returning({ id: workers.id });
  return rows.length > 0;
}

export async function listWorkers(db: Db): Promise<WorkerInfo[]> {
  const rows = await db.select().from(workers).orderBy(asc(workers.createdAt), asc(workers.name));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    capabilities: row.capabilities,
    prompts: row.prompts,
  }));
}
