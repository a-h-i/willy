import {
  type BasePrompt,
  type Capability,
  CapabilitySchema,
  type ClaimedJob,
  expandCapabilities,
  type JobDefinition,
  jobDefinition,
  LlmTaskSchema,
  llmTaskRequirement,
} from "@willy/shared";
import { and, asc, desc, eq, gt, inArray, lte, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client";
import { jobs } from "../db/schema";
import { loadLlmResolver } from "../llm/resolve";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export interface CompletedJob {
  id: string;
  type: string;
  payload: unknown;
  result: unknown;
}

/** A job attempt that ended without a result; `failed` when the job will not be retried. */
export interface EndedAttempt {
  id: string;
  type: string;
  failed: boolean;
  error: string;
}

/** Seconds a claim or heartbeat leases a job for. */
export const LEASE_SECONDS = 120;

export interface Clock {
  now?: Date;
}

/** Clock plus the base prompts the claiming worker reports. */
export interface ClaimOptions extends Clock {
  prompts?: BasePrompt[];
}

/** Clock plus an optional guard: only the worker with this id may act on the lease. */
export interface LeaseGuard extends Clock {
  workerId?: string;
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
const LLM_TASK_REQUIREMENTS = new Set<Capability>(LlmTaskSchema.options.map(llmTaskRequirement));
const LlmContextSchema = z.object({ serviceId: z.uuid() });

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

/** Lease is held: token (and worker, when given) matches, job is leased and the lease has not expired at `now`. */
function leaseHeld(id: string, leaseToken: string, now: Date, workerId?: string): SQL | undefined {
  return and(
    workerId === undefined ? undefined : eq(jobs.leasedBy, workerId),
    eq(jobs.id, id),
    eq(jobs.leaseToken, leaseToken),
    eq(jobs.status, "leased"),
    gt(jobs.leaseExpiresAt, now),
  );
}

/** Columns that end the current attempt: requeue with backoff, or fail when attempts are used up. */
function endAttempt(error: string, now: Date) {
  const nowParam = sql`${now.toISOString()}::timestamptz`;
  return {
    status: sql`CASE WHEN ${jobs.attempts} < ${jobs.maxAttempts} THEN 'queued' ELSE 'failed' END`,
    runAfter: sql`CASE WHEN ${jobs.attempts} < ${jobs.maxAttempts}
      THEN ${nowParam} + least(power(2, ${jobs.attempts}) * 10, ${MAX_BACKOFF_SECONDS}) * interval '1 second'
      ELSE ${jobs.runAfter} END`,
    lastError: error,
    leaseToken: null,
    leaseExpiresAt: null,
    leasedBy: null,
    updatedAt: now,
  };
}

/** The ended attempt as an update's returning columns. */
const endedAttempt = {
  id: jobs.id,
  type: jobs.type,
  failed: sql<boolean>`${jobs.status} = 'failed'`,
  error: sql<string>`${jobs.lastError}`,
};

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
  if (!parsed.success) throw new JobValidationError(parsed.error.message);
  return [...new Set([...def.requires, ...parsed.data])];
}

/** Queues a job; an active job with the same idempotency key is returned instead and, while still queued, takes the new payload, requires and any higher priority. */
export async function enqueue(
  db: DbOrTx,
  type: string,
  payload: unknown,
  opts: EnqueueOptions = {},
): Promise<{ id: string; created: boolean }> {
  const def = definitionOf(type);
  const parsed = def.payload.safeParse(payload);
  if (!parsed.success) throw new JobValidationError(parsed.error.message);
  const requires = requiresOf(def, opts.requires ?? []);
  const priority = opts.priority ?? 0;
  if (!Number.isInteger(priority) || Math.abs(priority) > MAX_PRIORITY) {
    throw new JobValidationError(`priority must be an integer within ±${MAX_PRIORITY}`);
  }
  const now = opts.now ?? new Date();
  const key = opts.idempotencyKey;
  for (let attempt = 0; attempt < ENQUEUE_ATTEMPTS; attempt++) {
    const [inserted] = await db
      .insert(jobs)
      .values({
        type,
        payload: parsed.data,
        requires,
        status: "queued",
        maxAttempts: def.maxAttempts,
        idempotencyKey: key,
        runAfter: opts.runAfter ?? now,
        priority,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: jobs.idempotencyKey,
        targetWhere: sql`${jobs.status} IN ('queued', 'leased')`,
        set: {
          payload: parsed.data,
          requires,
          priority: sql`GREATEST(${jobs.priority}, excluded.priority)`,
          ...(opts.expedite ? { runAfter: sql`LEAST(${jobs.runAfter}, excluded.run_after)` } : {}),
          updatedAt: now,
        },
        setWhere: sql`${jobs.status} = 'queued'`,
      })
      .returning({ id: jobs.id, created: sql<boolean>`xmax = 0` });
    if (inserted) return inserted;
    if (key === undefined) break;
    const [existing] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.idempotencyKey, key), inArray(jobs.status, ["queued", "leased"])));
    if (existing) return { id: existing.id, created: false };
  }
  throw new Error(`job insert for idempotency key ${key} found no row`);
}

/** Leases up to `max` due jobs whose requirements the capabilities satisfy, highest priority first, skipping rows other claimers hold; an LLM task is satisfied only by its resolved model. */
export async function claim(
  db: DbOrTx,
  workerId: string,
  capabilities: Capability[],
  max: number,
  leaseSeconds = LEASE_SECONDS,
  opts: ClaimOptions = {},
): Promise<ClaimedJob[]> {
  return (await claimLeases(db, workerId, capabilities, max, leaseSeconds, opts)).jobs;
}

/** `claim`, plus the attempts it ended because an LLM job lacks its service context. */
export async function claimLeases(
  db: DbOrTx,
  workerId: string,
  capabilities: Capability[],
  max: number,
  leaseSeconds = LEASE_SECONDS,
  opts: ClaimOptions = {},
): Promise<{ jobs: ClaimedJob[]; ended: EndedAttempt[] }> {
  const now = opts.now ?? new Date();
  const resolver = await loadLlmResolver(db);
  const offered = [
    ...expandCapabilities(capabilities).filter((cap) => !LLM_TASK_REQUIREMENTS.has(cap)),
    ...resolver.servableTasks(capabilities, opts.prompts ?? []),
  ];
  // Postgres never inlines a CTE with FOR UPDATE, so the due ids are locked once and LIMIT holds.
  const due = db.$with("due").as(
    db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.status, "queued"),
          lte(jobs.runAfter, now),
          sql`${jobs.requires} <@ ${textArray(offered)}`,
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
      leasedBy: workerId,
      attempts: sql`${jobs.attempts} + 1`,
      updatedAt: now,
    })
    .where(and(inArray(jobs.id, db.select({ id: due.id }).from(due)), eq(jobs.status, "queued")))
    .returning();
  rows.sort(
    (a, b) =>
      b.priority - a.priority ||
      a.runAfter.getTime() - b.runAfter.getTime() ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );
  const claimed: ClaimedJob[] = [];
  const ended: EndedAttempt[] = [];
  for (const row of rows) {
    const leaseToken = row.leaseToken as string;
    const job: ClaimedJob = {
      id: row.id,
      type: row.type,
      payload: row.payload,
      leaseToken,
      leaseExpiresAt: (row.leaseExpiresAt as Date).toISOString(),
      leaseSeconds,
      attempt: row.attempts,
    };
    const task = jobDefinition(row.type)?.llmTask;
    if (task === undefined) {
      claimed.push(job);
      continue;
    }
    const context = LlmContextSchema.safeParse(row.payload);
    if (!context.success) {
      const outcome = await fail(db, row.id, leaseToken, "llm_context_missing", { now });
      if (outcome !== "lost") ended.push(outcome);
      continue;
    }
    claimed.push({ ...job, llm: resolver.resolve(task, { serviceId: context.data.serviceId }) });
  }
  return { jobs: claimed, ended };
}

export async function heartbeat(
  db: DbOrTx,
  id: string,
  leaseToken: string,
  leaseSeconds = LEASE_SECONDS,
  opts: LeaseGuard = {},
): Promise<"ok" | "lost"> {
  const now = opts.now ?? new Date();
  const rows = await db
    .update(jobs)
    .set({ leaseExpiresAt: plusSeconds(now, leaseSeconds), updatedAt: now })
    .where(leaseHeld(id, leaseToken, now, opts.workerId))
    .returning({ id: jobs.id });
  return rows.length > 0 ? "ok" : "lost";
}

/** Copies a JSON value with every NUL character removed from its strings, since Postgres text and jsonb reject them. */
function stripNul(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("\u0000", "");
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
      .select({ id: jobs.id, type: jobs.type, payload: jobs.payload })
      .from(jobs)
      .where(leaseHeld(id, leaseToken, now, opts.workerId))
      .for("update");
    if (!job) return "lost";
    const parsed = definitionOf(job.type).result.safeParse(stripNul(result));
    if (!parsed.success) {
      const [ended] = await tx
        .update(jobs)
        .set(endAttempt(parsed.error.message, now))
        .where(eq(jobs.id, id))
        .returning(endedAttempt);
      if (!ended) throw new Error(`job ${id} vanished while locked`);
      return { invalid: ended };
    }
    const stored = parsed.data;
    await apply(tx, { ...job, result: stored }, now);
    await tx
      .update(jobs)
      .set({
        status: "done",
        result: stored,
        leaseToken: null,
        leaseExpiresAt: null,
        leasedBy: null,
        updatedAt: now,
      })
      .where(eq(jobs.id, id));
    return "ok";
  });
}

export async function fail(
  db: DbOrTx,
  id: string,
  leaseToken: string,
  error: string,
  opts: LeaseGuard = {},
): Promise<EndedAttempt | "lost"> {
  const now = opts.now ?? new Date();
  const [ended] = await db
    .update(jobs)
    .set(endAttempt(error, now))
    .where(leaseHeld(id, leaseToken, now, opts.workerId))
    .returning(endedAttempt);
  return ended ?? "lost";
}

/** Seconds a released job waits before it is claimable again. */
export const RELEASE_DELAY_SECONDS = 30;

/** Requeues a held job without using an attempt, claimable again after `RELEASE_DELAY_SECONDS`. */
export async function release(
  db: DbOrTx,
  id: string,
  leaseToken: string,
  reason: string,
  opts: LeaseGuard = {},
): Promise<{ id: string; type: string } | "lost"> {
  const now = opts.now ?? new Date();
  const [released] = await db
    .update(jobs)
    .set({
      status: "queued",
      attempts: sql`greatest(${jobs.attempts} - 1, 0)`,
      leaseToken: null,
      leaseExpiresAt: null,
      leasedBy: null,
      lastError: `released: ${reason}`,
      runAfter: plusSeconds(now, RELEASE_DELAY_SECONDS),
      updatedAt: now,
    })
    .where(leaseHeld(id, leaseToken, now, opts.workerId))
    .returning({ id: jobs.id, type: jobs.type });
  return released ?? "lost";
}

/** Ends the attempt of every leased job whose lease expired, skipping rows a completion holds. */
export async function reapExpired(db: DbOrTx, opts: Clock = {}): Promise<EndedAttempt[]> {
  const now = opts.now ?? new Date();
  const expired = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.status, "leased"), lte(jobs.leaseExpiresAt, now)))
    .for("update", { skipLocked: true });
  return db
    .update(jobs)
    .set(endAttempt(LEASE_EXPIRED, now))
    .where(and(inArray(jobs.id, expired), eq(jobs.status, "leased"), lte(jobs.leaseExpiresAt, now)))
    .returning(endedAttempt);
}
