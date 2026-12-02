import { isWorkerActive, type WorkerInfo, type WorkerToken } from "@willy/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { workers } from "../db/schema";
import { endSessionsOf } from "./sessions";

export interface AuthenticatedWorker {
  id: string;
  name: string;
}

/** A worker with this name exists. */
export class WorkerNameTakenError extends Error {
  constructor() {
    super("worker name taken");
  }
}

const isUniqueViolation = (err: unknown) =>
  typeof err === "object" &&
  err !== null &&
  ((err as { code?: string }).code === "23505" ||
    (err as { cause?: { code?: string } }).cause?.code === "23505");

const TOKEN_PREFIX = "wly_";

function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return TOKEN_PREFIX + Buffer.from(bytes).toString("base64url");
}

function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

/** Creates a worker and returns its plaintext token; only the token's SHA-256 is stored. */
export async function createWorkerToken(db: Db, name: string): Promise<WorkerToken> {
  const token = generateToken();
  const [row] = await db
    .insert(workers)
    .values({ name, tokenHash: hashToken(token) })
    .returning({ id: workers.id, name: workers.name, createdAt: workers.createdAt })
    .catch((err) => {
      throw isUniqueViolation(err) ? new WorkerNameTakenError() : err;
    });
  if (!row) throw new Error("worker insert returned no row");
  return { id: row.id, name: row.name, token, createdAt: row.createdAt.toISOString() };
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

/** Revokes the worker, keeping the first revocation time, and ends its live sessions; null when it does not exist. */
export async function revokeWorker(
  db: Db,
  id: string,
  now: Date,
): Promise<{ sessionsEnded: number } | null> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(workers)
      .set({ revokedAt: sql`coalesce(${workers.revokedAt}, ${now.toISOString()}::timestamptz)` })
      .where(eq(workers.id, id))
      .returning({ id: workers.id });
    if (rows.length === 0) return null;
    return { sessionsEnded: await endSessionsOf(tx, id, now) };
  });
}

export async function listWorkers(db: Db, now: Date): Promise<WorkerInfo[]> {
  const rows = await db.select().from(workers).orderBy(asc(workers.createdAt), asc(workers.name));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    active: isWorkerActive(row, now),
    capabilities: row.capabilities,
    prompts: row.prompts,
  }));
}
