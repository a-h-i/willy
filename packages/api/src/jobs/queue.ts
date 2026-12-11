import {
  type Capability,
  CapabilitySchema,
  type JobDefinition,
  jobDefinition,
} from "@willy/shared";
import type { ClaimedJob } from "@willy/shared/engine";
import { errorMessage, type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, desc, eq, gt, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../db/client";
import { jobs, workerSessions, workers } from "../db/schema";
import { touch } from "../live/touch";
import { liveSession } from "../workers/live";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export interface CompletedJob {
  id: string;
  type: string;
  payload: unknown;
  result: unknown;
  priority: number;
  /** The worker session completing the job. */
  sessionId: string | null;
}

/** A job attempt that ended without a result; `failed` when the job will not be retried, `handlerError` when its failure handler threw. */
export interface EndedAttempt {
  id: string;
  type: string;
  failed: boolean;
  error: string;
  handlerError?: string;
}

/** A job whose attempt ended without a result, as its failure handler sees it; `failed` when it will not be retried. */
export interface EndedJob {
  id: string;
  type: string;
  payload: unknown;
  failed: boolean;
  error: string;
}

/** Reacts to an attempt that ended without a result inside the transaction that ended it. */
export type FailureHandler = (tx: Tx, job: EndedJob, now: Date, logger: Logger) => Promise<void>;

/** Thrown by a failure handler to record its error on the attempt while keeping the handler's writes. */
export class KeepWritesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeepWritesError";
  }
}

/** Thrown by an applier to refuse a result: the attempt ends as for a result failing the job's schema. */
export class InvalidResultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidResultError";
  }
}

/** Seconds a claim or heartbeat leases a job for. */
export const LEASE_SECONDS = 120;

export interface Clock {
  now?: Date;
}

/** Clock plus the logger failure handlers write to. */
export interface Ending extends Clock {
  logger?: Logger;
}

/** Ending plus an optional guard: only the session with this id may act on the lease. */
export interface LeaseGuard extends Ending {
  sessionId?: string;
}

/** The session a claim leases for. */
export interface ClaimingSession {
  id: string;
}

/** A schema error as one line: `path: message`, issues joined by `; `. */
export function issuesLine(error: z.ZodError): string {
  return error.issues
    .map(({ path, message }) => (path.length > 0 ? `${path.join(".")}: ${message}` : message))
    .join("; ");
}

/** Thrown when a job type is unknown or its payload does not match the job's schema. */
export class JobValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobValidationError";
  }
}

const MAX_BACKOFF_SECONDS = 600;
const LEASE_EXPIRED = "lease expired";
const ENQUEUE_ATTEMPTS = 3;
const MAX_PRIORITY = 1_000_000;

function definitionOf(type: string): JobDefinition<unknown, unknown> {
  const def = jobDefinition(type);
  if (!def) throw new JobValidationError(`unknown job type: ${type}`);
  return def;
}

function textArray(values: string[]): SQL {
  return sql`ARRAY[${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )}]::text[]`;
}

function plusSeconds(now: Date, seconds: number): Date {
  return new Date(now.getTime() + seconds * 1000);
}

/** Lease is held: token (and session, when given) matches, job is leased and the lease has not expired at `now`. */
function leaseHeld(id: string, leaseToken: string, now: Date, sessionId?: string): SQL | undefined {
  return and(
    sessionId === undefined ? undefined : eq(jobs.leasedBySession, sessionId),
    eq(jobs.id, id),
    eq(jobs.leaseToken, leaseToken),
    eq(jobs.status, "leased"),
    gt(jobs.leaseExpiresAt, now),
  );
}

/** The latest a failed attempt may ask its retry to wait. */
const MAX_RETRY_AT_SECONDS = 3600;

/** Prefixes the error of a side-effect job whose action may or may not have happened. */
const OUTCOME_UNKNOWN = "outcome unknown: ";

/** Columns that end the current attempt: requeued with backoff unless final, out of attempts or a side effect; `outcomeUnknown` prefixes a side effect's error. */
function endAttempt(
  error: string,
  now: Date,
  opts: { retryAt?: Date; final?: boolean; outcomeUnknown?: boolean } = {},
) {
  const { retryAt, final = false, outcomeUnknown = false } = opts;
  const nowParam = sql`${now.toISOString()}::timestamptz`;
  const backoff = sql`${nowParam} + least(power(2, ${jobs.attempts}) * 10, ${MAX_BACKOFF_SECONDS}) * interval '1 second'`;
  const due = retryAt
    ? sql`greatest(${backoff}, least(${retryAt.toISOString()}::timestamptz, ${nowParam} + ${MAX_RETRY_AT_SECONDS} * interval '1 second'))`
    : backoff;
  const retries = final
    ? sql`false`
    : sql`NOT ${jobs.sideEffect} AND ${jobs.attempts} < ${jobs.maxAttempts}`;
  const lastError = outcomeUnknown
    ? sql`CASE WHEN ${jobs.sideEffect} THEN ${OUTCOME_UNKNOWN + error} ELSE ${error} END`
    : error;
  return {
    status: sql`CASE WHEN ${retries} THEN 'queued' ELSE 'failed' END`,
    runAfter: sql`CASE WHEN ${retries} THEN ${due} ELSE ${jobs.runAfter} END`,
    lastError,
    leaseToken: null,
    leaseExpiresAt: null,
    leasedBySession: null,
    connector: sql`CASE WHEN ${retries} THEN NULL ELSE ${jobs.connector} END`,
    updatedAt: now,
  };
}

/** The ended attempt and its payload as an update's returning columns. */
const endedAttempt = {
  id: jobs.id,
  type: jobs.type,
  failed: sql<boolean>`${jobs.status} = 'failed'`,
  error: sql<string>`${jobs.lastError}`,
  payload: jobs.payload,
};

type EndedRow = EndedAttempt & { payload: unknown };

const failureHandlers = new Map<string, FailureHandler>();

/** Registers the handler run for each attempt of this job type that ends without a result; throws when one is registered. */
export function onJobFailed(type: string, handler: FailureHandler): void {
  if (failureHandlers.has(type)) throw new Error(`failure handler for ${type} already registered`);
  failureHandlers.set(type, handler);
}

const runIdOf = (payload: unknown): string => {
  const runId = (payload as { runId?: unknown } | null)?.runId;
  return typeof runId === "string" ? runId : "";
};

/** Runs the failure handler of each ended attempt, in run id order, each in its own savepoint; a handler's error rides on its attempt and rolls back its writes unless it is a `KeepWritesError`. */
async function handleFailures(
  tx: Tx,
  rows: EndedRow[],
  now: Date,
  logger: Logger,
): Promise<EndedAttempt[]> {
  const handled = rows
    .flatMap((row) => {
      const handler = failureHandlers.get(row.type);
      return handler ? [{ row, handler, key: runIdOf(row.payload) }] : [];
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const errors = new Map<string, string>();
  for (const { row, handler } of handled) {
    const { id, type, payload, failed, error } = row;
    try {
      await tx.transaction(async (sp) => {
        try {
          await handler(sp, { id, type, payload, failed, error }, now, logger);
        } catch (err) {
          if (!(err instanceof KeepWritesError)) throw err;
          errors.set(id, err.message);
        }
      });
    } catch (err) {
      errors.set(id, errorMessage(err));
    }
  }
  return rows.map(({ payload: _, ...attempt }) => {
    const handlerError = errors.get(attempt.id);
    return handlerError === undefined ? attempt : { ...attempt, handlerError };
  });
}

/** Records that jobs changed: the workers page shows what each worker holds, the queue what waits. */
function touchJobs(db: DbOrTx): void {
  touch(db, { kind: "workers" });
  touch(db, { kind: "queue" });
}

/** The ended attempts of rows returned with `endedAttempt`, their failure handlers run and their jobs' topics touched, the pipelines' too for step jobs. */
async function endedAttempts(
  tx: Tx,
  rows: EndedRow[],
  now: Date,
  logger: Logger = silentLogger,
): Promise<EndedAttempt[]> {
  if (rows.length > 0) touchJobs(tx);
  if (rows.some((row) => row.type === "step")) touch(tx, { kind: "pipelines" });
  return handleFailures(tx, rows, now, logger);
}

export interface EnqueueOptions extends Clock {
  idempotencyKey?: string;
  runAfter?: Date;
  priority?: number;
  /** Capabilities required on top of the job definition's. */
  requires?: Capability[];
  /** On conflict with a queued job, moves its `runAfter` earlier to this one's. */
  expedite?: boolean;
}

function requiresOf(def: JobDefinition<unknown, unknown>, extra: Capability[]): Capability[] {
  const parsed = CapabilitySchema.array().safeParse(extra);
  if (!parsed.success) throw new JobValidationError(issuesLine(parsed.error));
  return [...new Set([...def.requires, ...parsed.data])];
}

/** The validated row a new job inserts. */
function newJob(type: string, payload: unknown, opts: EnqueueOptions) {
  const def = definitionOf(type);
  const parsed = def.payload.safeParse(payload);
  if (!parsed.success) throw new JobValidationError(issuesLine(parsed.error));
  const derived = def.requirements?.(parsed.data) ?? { all: [], any: [] };
  const requires = requiresOf(def, [...derived.all, ...(opts.requires ?? [])]);
  const requiresAny = [...new Set(derived.any)];
  const priority = opts.priority ?? 0;
  if (!Number.isInteger(priority) || Math.abs(priority) > MAX_PRIORITY) {
    throw new JobValidationError(`priority must be an integer within ±${MAX_PRIORITY}`);
  }
  const now = opts.now ?? new Date();
  return {
    type,
    payload: parsed.data,
    requires,
    requiresAny,
    status: "queued",
    maxAttempts: def.maxAttempts,
    idempotencyKey: opts.idempotencyKey,
    runAfter: opts.runAfter ?? now,
    priority,
    updatedAt: now,
  } satisfies typeof jobs.$inferInsert;
}

/** Queues a job; an active job with the same idempotency key is returned instead and, while still queued, takes the new payload, requirements and any higher priority. */
export async function enqueue(
  db: DbOrTx,
  type: string,
  payload: unknown,
  opts: EnqueueOptions = {},
): Promise<{ id: string; created: boolean }> {
  const row = newJob(type, payload, opts);
  const { payload: data, requires, requiresAny, updatedAt: now } = row;
  const key = opts.idempotencyKey;
  for (let attempt = 0; attempt < ENQUEUE_ATTEMPTS; attempt++) {
    const [inserted] = await db
      .insert(jobs)
      .values({ ...row, createdAt: row.updatedAt })
      .onConflictDoUpdate({
        target: jobs.idempotencyKey,
        targetWhere: sql`${jobs.status} IN ('queued', 'leased')`,
        set: {
          payload: data,
          requires,
          requiresAny,
          priority: sql`GREATEST(${jobs.priority}, excluded.priority)`,
          ...(opts.expedite ? { runAfter: sql`LEAST(${jobs.runAfter}, excluded.run_after)` } : {}),
          updatedAt: now,
        },
        setWhere: sql`${jobs.status} = 'queued'`,
      })
      .returning({ id: jobs.id, created: sql<boolean>`xmax = 0` });
    if (inserted) {
      touchJobs(db);
      return inserted;
    }
    if (key === undefined) break;
    const [existing] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.idempotencyKey, key), inArray(jobs.status, ["queued", "leased"])));
    if (existing) return { id: existing.id, created: false };
  }
  throw new Error(`job insert for idempotency key ${key} found no row`);
}

/** Leases up to `max` due jobs whose `requires` `want` and `with_` satisfy, highest priority first, skipping rows other claimers hold, while the session is live; a job with `requires_any` takes its first entry offered as its connector, and only when `want` has it, otherwise `want` has one of its `requires`; a job is a side effect when the session declares one of its `requires` side-effecting. */
export async function claimLeases(
  db: DbOrTx,
  session: ClaimingSession,
  want: Capability[],
  with_: Capability[],
  max: number,
  leaseSeconds = LEASE_SECONDS,
  opts: Clock = {},
): Promise<ClaimedJob[]> {
  const now = opts.now ?? new Date();
  const offered = [...new Set([...want, ...with_])];
  const connector = sql<string | null>`(SELECT any_of.capability
    FROM unnest(${jobs.requiresAny}) WITH ORDINALITY AS any_of(capability, position)
    WHERE any_of.capability = ANY(${textArray(offered)})
    ORDER BY any_of.position LIMIT 1)`;
  // Postgres never inlines a CTE with FOR UPDATE, so the due ids are locked once and LIMIT holds.
  const due = db.$with("due").as(
    db
      .select({ id: jobs.id, connector: connector.as("connector") })
      .from(jobs)
      .where(
        and(
          eq(jobs.status, "queued"),
          lte(jobs.runAfter, now),
          sql`${jobs.requires} <@ ${textArray(offered)}`,
          sql`CASE WHEN cardinality(${jobs.requiresAny}) = 0
            THEN ${jobs.requires} && ${textArray(want)}
            ELSE ${connector} = ANY(${textArray(want)}) END`,
          sql`EXISTS (${db
            .select({ one: sql`1` })
            .from(workerSessions)
            .innerJoin(workers, eq(workers.id, workerSessions.workerId))
            .where(and(eq(workerSessions.id, session.id), liveSession(now)))})`,
        ),
      )
      .orderBy(desc(jobs.priority), asc(jobs.runAfter), asc(jobs.createdAt))
      .limit(max)
      .for("update", { skipLocked: true }),
  );
  const rows = await db
    .with(due)
    .update(jobs)
    .set({
      status: "leased",
      leaseToken: sql`gen_random_uuid()`,
      leaseExpiresAt: plusSeconds(now, leaseSeconds),
      leasedBySession: session.id,
      connector: sql`(SELECT ${due.connector} FROM ${due} WHERE ${due.id} = ${jobs.id})`,
      attempts: sql`${jobs.attempts} + 1`,
      sideEffect: sql`${jobs.requires} && (SELECT side_effect_tools FROM worker_sessions WHERE worker_sessions.id = ${session.id})`,
      updatedAt: now,
    })
    .where(and(inArray(jobs.id, db.select({ id: due.id }).from(due)), eq(jobs.status, "queued")))
    .returning();
  if (rows.length > 0) touch(db, { kind: "queue" });
  if (rows.some((row) => row.type === "step")) touch(db, { kind: "pipelines" });
  rows.sort(
    (a, b) =>
      b.priority - a.priority ||
      a.runAfter.getTime() - b.runAfter.getTime() ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    payload: row.payload,
    leaseToken: row.leaseToken as string,
    leaseExpiresAt: (row.leaseExpiresAt as Date).toISOString(),
    leaseSeconds,
    attempt: row.attempts,
    ...(row.connector === null ? {} : { connector: row.connector }),
  }));
}

/** Extends every unexpired lease the session holds to `now + leaseSeconds`, locking the rows by id; returns each job with its lease token. */
export async function extendLeases(
  tx: DbOrTx,
  sessionId: string,
  leaseSeconds: number,
  now: Date,
): Promise<{ jobId: string; leaseToken: string }[]> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const rows = await tx.execute<{ jobId: string; leaseToken: string }>(sql`
    WITH held AS (
      SELECT id FROM jobs
      WHERE leased_by_session = ${sessionId} AND status = 'leased' AND lease_expires_at > ${at}
      ORDER BY id FOR UPDATE)
    UPDATE jobs SET lease_expires_at = ${plusSeconds(now, leaseSeconds).toISOString()}::timestamptz,
      updated_at = ${at}
    FROM held WHERE jobs.id = held.id
    RETURNING jobs.id AS "jobId", jobs.lease_token AS "leaseToken"`);
  return [...rows];
}

/** Copies a JSON value with every NUL character removed and every lone surrogate replaced in its strings, since Postgres text and jsonb reject them. */
export function stripNul(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("\u0000", "").toWellFormed();
  if (Array.isArray(value)) return value.map(stripNul);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripNul(v)]));
  }
  return value;
}

/** Applies a valid result and marks the job done in one transaction, only while the lease is held. */
export async function complete(
  db: DbOrTx,
  id: string,
  leaseToken: string,
  result: unknown,
  apply: (tx: Tx, job: CompletedJob, now: Date) => Promise<void>,
  opts: LeaseGuard = {},
): Promise<"ok" | "lost" | { invalid: EndedAttempt }> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const [job] = await tx
      .select({
        id: jobs.id,
        type: jobs.type,
        payload: jobs.payload,
        priority: jobs.priority,
        sessionId: jobs.leasedBySession,
      })
      .from(jobs)
      .where(leaseHeld(id, leaseToken, now, opts.sessionId))
      .for("update");
    if (!job) return "lost";
    const invalid = async (error: string) => {
      const [ended] = await tx
        .update(jobs)
        .set(endAttempt(error, now))
        .where(eq(jobs.id, id))
        .returning(endedAttempt);
      if (!ended) throw new Error(`job ${id} vanished while locked`);
      return { invalid: (await endedAttempts(tx, [ended], now, opts.logger))[0] as EndedAttempt };
    };
    const def = definitionOf(job.type);
    const parsed = def.result.safeParse(stripNul(result));
    if (!parsed.success) return invalid(issuesLine(parsed.error));
    const stored = parsed.data;
    try {
      await tx.transaction((sp) => apply(sp, { ...job, result: stored }, now));
    } catch (err) {
      if (err instanceof InvalidResultError) return invalid(err.message);
      throw err;
    }
    await tx
      .update(jobs)
      .set({
        status: "done",
        result: stored,
        leaseToken: null,
        leaseExpiresAt: null,
        leasedBySession: null,
        updatedAt: now,
      })
      .where(eq(jobs.id, id));
    touchJobs(tx);
    return "ok";
  });
}

/** Ends the held attempt as failed: requeued while attempts remain and it is neither final nor a side effect, else failed for good. */
export async function fail(
  db: DbOrTx,
  id: string,
  leaseToken: string,
  error: string,
  opts: LeaseGuard & { retryAt?: Date; final?: boolean } = {},
): Promise<EndedAttempt | "lost"> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const [ended] = await tx
      .update(jobs)
      .set(endAttempt(error, now, { retryAt: opts.retryAt, final: opts.final }))
      .where(leaseHeld(id, leaseToken, now, opts.sessionId))
      .returning(endedAttempt);
    return ended
      ? ((await endedAttempts(tx, [ended], now, opts.logger))[0] as EndedAttempt)
      : "lost";
  });
}

/** Seconds a released job waits before it is claimable again. */
export const RELEASE_DELAY_SECONDS = 30;

/** Requeues a held job without using an attempt, claimable again after `RELEASE_DELAY_SECONDS`, and runs its failure handler; a side-effect job instead ends its attempt failed with its outcome unknown. */
export async function release(
  db: DbOrTx,
  id: string,
  leaseToken: string,
  reason: string,
  opts: LeaseGuard = {},
): Promise<{ id: string; type: string } | { ended: EndedAttempt } | "lost"> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const held = leaseHeld(id, leaseToken, now, opts.sessionId);
    const [ended] = await tx
      .update(jobs)
      .set(endAttempt(`released (${reason})`, now, { outcomeUnknown: true }))
      .where(and(held, eq(jobs.sideEffect, true)))
      .returning(endedAttempt);
    if (ended) {
      return { ended: (await endedAttempts(tx, [ended], now, opts.logger))[0] as EndedAttempt };
    }
    const [released] = await tx
      .update(jobs)
      .set({
        status: "queued",
        attempts: sql`greatest(${jobs.attempts} - 1, 0)`,
        leaseToken: null,
        leaseExpiresAt: null,
        leasedBySession: null,
        connector: null,
        lastError: `released: ${reason}`,
        runAfter: plusSeconds(now, RELEASE_DELAY_SECONDS),
        updatedAt: now,
      })
      .where(held)
      .returning({ id: jobs.id, type: jobs.type, payload: jobs.payload, error: jobs.lastError });
    if (!released) return "lost";
    touchJobs(tx);
    if (released.type === "step") touch(tx, { kind: "pipelines" });
    const [handled] = await handleFailures(
      tx,
      [{ ...released, error: released.error ?? "", failed: false }],
      now,
      opts.logger ?? silentLogger,
    );
    if (handled?.handlerError !== undefined) {
      (opts.logger ?? silentLogger).error(
        { jobId: released.id, err: handled.handlerError },
        "released job's failure handler failed",
      );
    }
    return { id: released.id, type: released.type };
  });
}

/** Ends the attempt of every leased job whose lease expired, skipping rows a completion holds. */
export async function reapExpired(db: DbOrTx, opts: Ending = {}): Promise<EndedAttempt[]> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const expired = tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.status, "leased"), lte(jobs.leaseExpiresAt, now)))
      .for("update", { skipLocked: true });
    const rows = await tx
      .update(jobs)
      .set(endAttempt(LEASE_EXPIRED, now, { outcomeUnknown: true }))
      .where(
        and(inArray(jobs.id, expired), eq(jobs.status, "leased"), lte(jobs.leaseExpiresAt, now)),
      )
      .returning(endedAttempt);
    return endedAttempts(tx, rows, now, opts.logger);
  });
}

/** Fails these jobs for good while they are queued, with no failure handler; returns the ids it failed. */
export async function cancelQueued(
  tx: Tx,
  jobIds: string[],
  reason: string,
  opts: Clock = {},
): Promise<string[]> {
  if (jobIds.length === 0) return [];
  const now = opts.now ?? new Date();
  const rows = await tx
    .update(jobs)
    .set({ status: "failed", lastError: reason, updatedAt: now })
    .where(and(inArray(jobs.id, jobIds), eq(jobs.status, "queued")))
    .returning({ id: jobs.id });
  if (rows.length > 0) touchJobs(tx);
  return rows.map((row) => row.id);
}
