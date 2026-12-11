import type { Capability } from "@willy/shared";
import { type IdentifyRequest, toolCapability } from "@willy/shared/engine";
import { and, eq, isNull, sql, TransactionRollbackError } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client";
import { workerSessions, workers } from "../db/schema";
import { type DbOrTx, extendLeases, LEASE_SECONDS, type Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { liveSession, sessionOpen } from "./live";
import { recordOffers } from "./offers";

/** A session heartbeats this many times within its lifetime, which is a lease's. */
const HEARTBEATS_PER_LEASE = 4;

/** How often a worker heartbeats its session. */
export const heartbeatSecondsFor = (leaseSeconds: number) =>
  Math.max(1, Math.floor(leaseSeconds / HEARTBEATS_PER_LEASE));

const PRUNE_AFTER_MS = 24 * 60 * 60_000;

export type { SessionEndReason } from "../db/schema";

export interface LiveSession {
  id: string;
  workerId: string;
  instance: string;
  capabilities: Capability[];
}

/** When a session heartbeated at `now` expires. */
const lifetimeFrom = (now: Date, leaseSeconds: number) =>
  new Date(now.getTime() + leaseSeconds * 1000);

const isUuid = (id: string) => z.uuid().safeParse(id).success;

const at = (now: Date) => sql`${now.toISOString()}::timestamptz`;

/** Records a change of the live session set, which the workers list, the queue's offers and every waiting step's reason read. */
function touchSessionSet(db: DbOrTx): void {
  touch(db, { kind: "workers" });
  touch(db, { kind: "pipelines" });
  touch(db, { kind: "queue" });
}

/** Opens a session for a token that is not revoked, waiting for a revoke in flight. */
export async function openSession(
  db: Db,
  workerId: string,
  identify: IdentifyRequest,
  now: Date,
  leaseSeconds = LEASE_SECONDS,
): Promise<{ id: string; expiresAt: Date } | "revoked"> {
  return db.transaction(async (tx) => {
    const seen = await tx
      .update(workers)
      .set({ lastSeenAt: now })
      .where(and(eq(workers.id, workerId), isNull(workers.revokedAt)))
      .returning({ id: workers.id });
    if (seen.length === 0) return "revoked";
    const expiresAt = lifetimeFrom(now, leaseSeconds);
    const [row] = await tx
      .insert(workerSessions)
      .values({
        workerId,
        protocolVersion: identify.protocolVersion,
        buildVersion: identify.buildVersion,
        instance: identify.instance,
        capabilities: identify.capabilities,
        lanes: identify.lanes,
        sideEffectTools: identify.tools
          .filter((t) => t.sideEffect)
          .map((t) => toolCapability(t.name)),
        createdAt: now,
        lastHeartbeatAt: now,
        expiresAt,
      })
      .returning({ id: workerSessions.id, expiresAt: workerSessions.expiresAt });
    if (!row) throw new Error("worker session insert returned no row");
    await recordOffers(tx, identify, now);
    touchSessionSet(tx);
    return row;
  });
}

/** The token's session with this id: live, ended or expired (`"expired"`), or not its own (`"unknown"`). */
export async function findSession(
  db: DbOrTx,
  workerId: string,
  id: string,
  now: Date,
): Promise<LiveSession | "unknown" | "expired"> {
  if (!isUuid(id)) return "unknown";
  const [row] = await db
    .select({
      id: workerSessions.id,
      workerId: workerSessions.workerId,
      instance: workerSessions.instance,
      capabilities: workerSessions.capabilities,
      live: sql<boolean>`${liveSession(now)}`,
    })
    .from(workerSessions)
    .innerJoin(workers, eq(workers.id, workerSessions.workerId))
    .where(and(eq(workerSessions.id, id), eq(workerSessions.workerId, workerId)));
  if (!row) return "unknown";
  const { live, ...session } = row;
  return live ? session : "expired";
}

/** Heartbeats the session in one transaction, in lock order: the token's `last_seen_at`, the session's expiry, then every lease it holds; `"expired"` when the token is revoked or the session no longer live. */
export async function beatSession(
  db: Db,
  session: LiveSession,
  opts: { now: Date; leaseSeconds: number },
): Promise<{ expiresAt: Date; held: { jobId: string; leaseToken: string }[] } | "expired"> {
  const { now } = opts;
  return db
    .transaction(async (tx) => {
      const seen = await tx
        .update(workers)
        .set({ lastSeenAt: now })
        .where(and(eq(workers.id, session.workerId), isNull(workers.revokedAt)))
        .returning({ id: workers.id });
      if (seen.length === 0) return tx.rollback();
      const [extended] = await tx
        .update(workerSessions)
        .set({ lastHeartbeatAt: now, expiresAt: lifetimeFrom(now, opts.leaseSeconds) })
        .where(and(eq(workerSessions.id, session.id), sessionOpen(now)))
        .returning({ expiresAt: workerSessions.expiresAt });
      if (!extended) return tx.rollback();
      touch(tx, { kind: "workers" });
      return {
        expiresAt: extended.expiresAt,
        held: await extendLeases(tx, session.id, opts.leaseSeconds, now),
      };
    })
    .catch((err: unknown) => {
      if (err instanceof TransactionRollbackError) return "expired" as const;
      throw err;
    });
}

/** Ends the token's live session; `"ended"` when it had already ended or expired. */
export async function closeSession(
  db: Db,
  workerId: string,
  id: string,
  now: Date,
): Promise<"closed" | "ended" | "unknown"> {
  if (!isUuid(id)) return "unknown";
  const ownSession = and(eq(workerSessions.id, id), eq(workerSessions.workerId, workerId));
  const closed = await db
    .update(workerSessions)
    .set({ endedAt: now, endReason: "closed" })
    .where(and(ownSession, sessionOpen(now)))
    .returning({ id: workerSessions.id });
  if (closed.length > 0) {
    touchSessionSet(db);
    return "closed";
  }
  const [found] = await db.select({ id: workerSessions.id }).from(workerSessions).where(ownSession);
  return found ? "ended" : "unknown";
}

/** Ends the token's sessions live at `now` as revoked; the caller holds its `workers` row. */
export async function endSessionsOf(tx: Tx, workerId: string, now: Date): Promise<number> {
  const ended = await tx.execute(sql`
    UPDATE worker_sessions SET ended_at = ${at(now)}, end_reason = 'revoked'
    WHERE id IN (
      SELECT id FROM worker_sessions
      WHERE worker_id = ${workerId} AND ${sessionOpen(now)}
      ORDER BY id FOR UPDATE)`);
  if (ended.count > 0) touchSessionSet(tx);
  return ended.count;
}

/** Ends sessions past `expires_at` as expired and deletes sessions ended over a day ago. */
export async function sweepWorkerSessions(
  tx: Tx,
  now: Date,
): Promise<{ expired: number; pruned: number }> {
  const expired = await tx.execute(sql`
    UPDATE worker_sessions SET ended_at = expires_at, end_reason = 'expired'
    WHERE id IN (
      SELECT id FROM worker_sessions
      WHERE ended_at IS NULL AND expires_at <= ${at(now)}
      ORDER BY id FOR UPDATE)`);
  const pruned = await tx.execute(sql`
    DELETE FROM worker_sessions
    WHERE ended_at < ${at(new Date(now.getTime() - PRUNE_AFTER_MS))}`);
  if (expired.count > 0) touchSessionSet(tx);
  else if (pruned.count > 0) touch(tx, { kind: "workers" });
  return { expired: expired.count, pruned: pruned.count };
}
