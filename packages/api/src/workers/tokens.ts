import type { WorkerInfo, WorkerToken } from "@willy/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { jobs, workerSessions, workers } from "../db/schema";
import { touch } from "../live/touch";
import { liveSession } from "./live";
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
  touch(db, { kind: "workers" });
  return { id: row.id, name: row.name, token, createdAt: row.createdAt.toISOString() };
}

/** Returns the worker owning the token while it is not revoked, or null. */
export async function authenticateWorker(
  db: Db,
  token: string,
): Promise<AuthenticatedWorker | null> {
  const [row] = await db
    .select({ id: workers.id, name: workers.name })
    .from(workers)
    .where(and(eq(workers.tokenHash, hashToken(token)), isNull(workers.revokedAt)));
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
    touch(tx, { kind: "workers" });
    return { sessionsEnded: await endSessionsOf(tx, id, now) };
  });
}

/** Every token with its live sessions, oldest first, each with the number of jobs it holds leased; a token is active when it has one. */
export async function listWorkers(db: Db, now: Date): Promise<WorkerInfo[]> {
  const tokens = await db.select().from(workers).orderBy(asc(workers.createdAt), asc(workers.name));
  const live = await db
    .select({
      id: workerSessions.id,
      workerId: workerSessions.workerId,
      instance: workerSessions.instance,
      buildVersion: workerSessions.buildVersion,
      protocolVersion: workerSessions.protocolVersion,
      createdAt: workerSessions.createdAt,
      lastHeartbeatAt: workerSessions.lastHeartbeatAt,
      lanes: workerSessions.lanes,
      prompts: workerSessions.prompts,
      running: sql<number>`(SELECT count(*)::int FROM ${jobs}
        WHERE ${jobs.leasedBySession} = ${workerSessions.id} AND ${jobs.status} = 'leased')`,
    })
    .from(workerSessions)
    .innerJoin(workers, eq(workers.id, workerSessions.workerId))
    .where(liveSession(now))
    .orderBy(asc(workerSessions.createdAt), asc(workerSessions.id));
  const byWorker = new Map<string, WorkerInfo["sessions"]>();
  for (const { workerId, createdAt, lastHeartbeatAt, ...session } of live) {
    const sessions = byWorker.get(workerId) ?? [];
    sessions.push({
      ...session,
      createdAt: createdAt.toISOString(),
      lastHeartbeatAt: lastHeartbeatAt.toISOString(),
    });
    byWorker.set(workerId, sessions);
  }
  return tokens.map((row) => {
    const sessions = byWorker.get(row.id) ?? [];
    return {
      id: row.id,
      name: row.name,
      createdAt: row.createdAt.toISOString(),
      lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
      revokedAt: row.revokedAt?.toISOString() ?? null,
      active: sessions.length > 0,
      sessions,
    };
  });
}
