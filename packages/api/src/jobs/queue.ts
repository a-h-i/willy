import {
  type Capability,
  CapabilitySchema,
  type ClaimedJob,
  expandCapabilities,
  type JobDefinition,
  jobDefinition,
  type LeaseLlm,
  LlmTaskSchema,
  llmTaskRequirement,
} from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, type Column, desc, eq, gt, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, flowRuns, jobs, workerSessions, workers } from "../db/schema";
import { touch } from "../live/touch";
import { type LlmResolver, loadLlmResolver } from "../llm/resolve";
import { fitRequest } from "../qualify/lease-prompt";
import { liveSession } from "../workers/live";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export interface CompletedJob {
  id: string;
  type: string;
  payload: unknown;
  result: unknown;
  flowNode: string | null;
  priority: number;
  companyId: string | null;
  /** The worker session completing the job. */
  sessionId: string | null;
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

/** Clock plus an optional guard: only the session with this id may act on the lease. */
export interface LeaseGuard extends Clock {
  sessionId?: string;
}

/** The session a claim leases for. */
export interface ClaimingSession {
  id: string;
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
const QUALIFY_FIT = "qualify_fit";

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

/** Columns that end the current attempt: requeue with backoff (or at `retryAt` when later, at most an hour on), or fail when attempts are used up or the failure is final. */
function endAttempt(error: string, now: Date, retryAt?: Date, final = false) {
  const nowParam = sql`${now.toISOString()}::timestamptz`;
  const backoff = sql`${nowParam} + least(power(2, ${jobs.attempts}) * 10, ${MAX_BACKOFF_SECONDS}) * interval '1 second'`;
  const due = retryAt
    ? sql`greatest(${backoff}, least(${retryAt.toISOString()}::timestamptz, ${nowParam} + ${MAX_RETRY_AT_SECONDS} * interval '1 second'))`
    : backoff;
  const retries = final ? sql`false` : sql`${jobs.attempts} < ${jobs.maxAttempts}`;
  return {
    status: sql`CASE WHEN ${retries} THEN 'queued' ELSE 'failed' END`,
    runAfter: sql`CASE WHEN ${retries} THEN ${due} ELSE ${jobs.runAfter} END`,
    lastError: error,
    leaseToken: null,
    leaseExpiresAt: null,
    leasedBySession: null,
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

/** The ended attempt's columns plus the company its job belongs to. */
const endedWithCompany = { ...endedAttempt, companyId: jobs.companyId };

const SOURCE_RUN = "source_run";

/** A job whose change the topics follow: its type and company. */
interface TouchedJob {
  type: string;
  companyId: string | null;
}

/** Records that jobs changed: the queue, the pipelines, the workers, each company's lead and, for a source run, the sources. */
function touchJobs(db: DbOrTx, changed: TouchedJob[]): void {
  touch(db, { kind: "queue" });
  touch(db, { kind: "pipelines" });
  touch(db, { kind: "workers" });
  if (changed.some((job) => job.type === SOURCE_RUN)) touch(db, { kind: "sources" });
  for (const companyId of new Set(changed.map((job) => job.companyId))) {
    if (companyId !== null) touch(db, { kind: "lead", companyId });
  }
}

/** The ended attempts of rows returned with `endedWithCompany`, their jobs' topics touched. */
function endedAttempts(db: DbOrTx, rows: (EndedAttempt & { companyId: string | null })[]) {
  if (rows.length > 0) touchJobs(db, rows);
  return rows.map(({ companyId: _, ...attempt }) => attempt);
}

export interface EnqueueOptions extends Clock {
  idempotencyKey?: string;
  runAfter?: Date;
  priority?: number;
  /** Capabilities required on top of the job definition's. */
  requires?: Capability[];
  /** On conflict with a queued job, moves its `runAfter` earlier to this one's. */
  expedite?: boolean;
  /** Tags the job as the step of this flow node for this company. */
  flow?: { node: string; companyId: string };
}

function requiresOf(def: JobDefinition<unknown, unknown>, extra: Capability[]): Capability[] {
  const parsed = CapabilitySchema.array().safeParse(extra);
  if (!parsed.success) throw new JobValidationError(parsed.error.message);
  return [...new Set([...def.requires, ...parsed.data])];
}

/** The validated row a new job inserts. */
function newJob(type: string, payload: unknown, opts: EnqueueOptions) {
  const def = definitionOf(type);
  const parsed = def.payload.safeParse(payload);
  if (!parsed.success) throw new JobValidationError(parsed.error.message);
  const requires = requiresOf(def, opts.requires ?? []);
  if (def.needsOneLlm && requires.filter((c) => c.startsWith("llm:")).length !== 1) {
    throw new JobValidationError(`${type} needs exactly one llm capability`);
  }
  const priority = opts.priority ?? 0;
  if (!Number.isInteger(priority) || Math.abs(priority) > MAX_PRIORITY) {
    throw new JobValidationError(`priority must be an integer within ±${MAX_PRIORITY}`);
  }
  const now = opts.now ?? new Date();
  return {
    type,
    payload: parsed.data,
    requires,
    status: "queued",
    maxAttempts: def.maxAttempts,
    idempotencyKey: opts.idempotencyKey,
    runAfter: opts.runAfter ?? now,
    priority,
    updatedAt: now,
    flowNode: opts.flow?.node ?? null,
    companyId: opts.flow?.companyId ?? null,
  } satisfies typeof jobs.$inferInsert;
}

/** Queues a job; an active job with the same idempotency key is returned instead and, while still queued, takes the new payload, requires and any higher priority. */
export async function enqueue(
  db: DbOrTx,
  type: string,
  payload: unknown,
  opts: EnqueueOptions = {},
): Promise<{ id: string; created: boolean }> {
  const row = newJob(type, payload, opts);
  const { payload: data, requires, updatedAt: now } = row;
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
          priority: sql`GREATEST(${jobs.priority}, excluded.priority)`,
          ...(opts.expedite ? { runAfter: sql`LEAST(${jobs.runAfter}, excluded.run_after)` } : {}),
          updatedAt: now,
        },
        setWhere: sql`${jobs.status} = 'queued'`,
      })
      .returning({ id: jobs.id, created: sql<boolean>`xmax = 0` });
    if (inserted) {
      touchJobs(db, [row]);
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

/** Queues a job unless an active job has the same idempotency key, without reading or locking that job; returns whether a row was created. */
export async function enqueueOnce(
  db: DbOrTx,
  type: string,
  payload: unknown,
  opts: EnqueueOptions = {},
): Promise<boolean> {
  const row = newJob(type, payload, opts);
  const inserted = await db
    .insert(jobs)
    .values({ ...row, createdAt: row.updatedAt })
    .onConflictDoNothing({
      target: jobs.idempotencyKey,
      where: sql`${jobs.status} IN ('queued', 'leased')`,
    })
    .returning({ id: jobs.id });
  if (inserted.length === 0) return false;
  touchJobs(db, [row]);
  return true;
}

/** The requirements a claim offering these capabilities satisfies; an LLM task only through its resolved model. */
function offer(resolver: LlmResolver, capabilities: Capability[]) {
  return [
    ...expandCapabilities(capabilities).filter((cap) => !LLM_TASK_REQUIREMENTS.has(cap)),
    ...resolver.servableTasks(capabilities),
  ];
}

/** The fit's model call and prompt hash, or null when its prompt cannot be built. */
function fitRequestOf(
  row: { id: string; payload: unknown },
  lease: LeaseLlm | null,
  opts: ClaimOptions,
) {
  try {
    if (lease === null) throw new Error("the claim resolved no model");
    return fitRequest(row.payload, lease);
  } catch (err) {
    (opts.logger ?? silentLogger).error({ err, jobId: row.id }, "prompt build failed");
    return null;
  }
}

/** Stores each leased fit's prompt hash in one statement, only while its lease token is unchanged, locking the rows in id order as `extendLeases` does. */
async function storePromptHashes(
  db: DbOrTx,
  hashes: { id: string; leaseToken: string; sha256: string }[],
): Promise<void> {
  if (hashes.length === 0) return;
  const values = sql.join(
    hashes.map((h) => sql`(${h.id}::uuid, ${h.leaseToken}::uuid, ${h.sha256})`),
    sql`, `,
  );
  await db.execute(sql`
    WITH v(id, token, sha) AS (VALUES ${values}),
    locked AS (
      SELECT jobs.id FROM jobs JOIN v ON jobs.id = v.id AND jobs.lease_token = v.token
      ORDER BY jobs.id FOR UPDATE OF jobs)
    UPDATE jobs SET lease_prompt_sha256 = v.sha
    FROM locked JOIN v ON v.id = locked.id
    WHERE jobs.id = locked.id`);
}

/** The flow fields a claim-time check reads. */
export interface StepJob {
  type: string;
  flowNode: string | null;
  companyId: string | null;
}

export interface ClaimOptions extends Clock {
  /** Answers whether a leased job is still needed; one it answers false for ends done at claim. */
  needed?: (job: StepJob) => Promise<boolean>;
  /** True for a job `needed` can end; any other is handed out without the check. Every job when unset. */
  checks?: (job: StepJob) => boolean;
  logger?: Logger;
}

/** True unless `needed` answers false; an error in it is logged and counts as needed. */
async function stillNeeded(job: StepJob & { id: string }, opts: ClaimOptions): Promise<boolean> {
  if (!opts.needed) return true;
  try {
    return await opts.needed(job);
  } catch (err) {
    (opts.logger ?? silentLogger).error(
      { err, jobId: job.id, type: job.type },
      "step check failed",
    );
    return true;
  }
}

/** True unless the job's company is on a run other than `seen`, the run the check read. */
const ofSeenRun = (seen: string | null) => sql`NOT EXISTS (SELECT 1 FROM ${companies}
  LEFT JOIN ${flowRuns} ON ${flowRuns.companyId} = ${companies.id}
  WHERE ${companies.id} = ${jobs.companyId}
    AND ${flowRuns.startedAt} IS DISTINCT FROM ${seen}::timestamptz)`;

/** The value for a skipped job; the column unchanged otherwise. */
const ifSeenRun = (seen: string | null, value: SQL, column: Column) =>
  sql`CASE WHEN ${ofSeenRun(seen)} THEN ${value} ELSE ${column} END`;

/** The company's run start as the database holds it, read before a check so the skip can tell a run the check missed. */
async function runSeen(db: DbOrTx, companyId: string | null): Promise<string | null> {
  if (companyId === null) return null;
  const [row] = await db
    .select({ at: sql<string | null>`${flowRuns.startedAt}::text` })
    .from(flowRuns)
    .where(eq(flowRuns.companyId, companyId));
  return row?.at ?? null;
}

/** Ends a held job as done with no result; "kept" when its company is on a run other than `seen`, "lost" when the lease was. */
async function skip(
  db: DbOrTx,
  id: string,
  leaseToken: string,
  now: Date,
  sessionId: string,
  seen: string | null,
): Promise<{ id: string; type: string } | "kept" | "lost"> {
  const [row] = await db
    .update(jobs)
    .set({
      status: ifSeenRun(seen, sql`'done'`, jobs.status),
      result: ifSeenRun(seen, sql`NULL`, jobs.result),
      leaseToken: ifSeenRun(seen, sql`NULL`, jobs.leaseToken),
      leaseExpiresAt: ifSeenRun(seen, sql`NULL`, jobs.leaseExpiresAt),
      leasedBySession: ifSeenRun(seen, sql`NULL`, jobs.leasedBySession),
      updatedAt: now,
    })
    .where(leaseHeld(id, leaseToken, now, sessionId))
    .returning({ id: jobs.id, type: jobs.type, status: jobs.status, companyId: jobs.companyId });
  if (!row) return "lost";
  if (row.status !== "done") return "kept";
  touchJobs(db, [row]);
  return { id: row.id, type: row.type };
}

/** Leases up to `max` due jobs whose requirements `want` and `with_` satisfy and at least one of which `want` does, highest priority first, skipping rows other claimers hold, while the session is live; ends at once a job `opts.needed` answers false for; hands each fit the prompt built for it; also returns the jobs it ended so and the attempts it ended because a fit's prompt could not be built. */
export async function claimLeases(
  db: DbOrTx,
  session: ClaimingSession,
  want: Capability[],
  with_: Capability[],
  max: number,
  leaseSeconds = LEASE_SECONDS,
  opts: ClaimOptions = {},
): Promise<{
  jobs: ClaimedJob[];
  ended: EndedAttempt[];
  skipped: { id: string; type: string }[];
}> {
  const now = opts.now ?? new Date();
  const resolver = await loadLlmResolver(db);
  const offered = offer(resolver, [...want, ...with_]);
  const wanted = offer(resolver, want);
  const lease = resolver.leaseFor("qualify", [...want, ...with_]);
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
          sql`${jobs.requires} && ${textArray(wanted)}`,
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
      attempts: sql`${jobs.attempts} + 1`,
      updatedAt: now,
      leaseLlm:
        lease === null
          ? null
          : sql`CASE WHEN ${jobs.type} = ${QUALIFY_FIT} THEN ${JSON.stringify(lease)}::jsonb ELSE NULL END`,
      leasePromptSha256: null,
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
  const skipped: { id: string; type: string }[] = [];
  const hashes: { id: string; leaseToken: string; sha256: string }[] = [];
  for (const row of rows) {
    const leaseToken = row.leaseToken as string;
    const checked = opts.needed !== undefined && (opts.checks?.(row) ?? true);
    const seen = checked ? await runSeen(db, row.companyId) : null;
    if (checked && !(await stillNeeded(row, opts))) {
      const done = await skip(db, row.id, leaseToken, now, session.id, seen);
      if (done === "lost") continue;
      if (done !== "kept") {
        skipped.push(done);
        continue;
      }
    }
    const job: ClaimedJob = {
      id: row.id,
      type: row.type,
      payload: row.payload,
      leaseToken,
      leaseExpiresAt: (row.leaseExpiresAt as Date).toISOString(),
      leaseSeconds,
      attempt: row.attempts,
    };
    if (row.type !== QUALIFY_FIT) {
      claimed.push(job);
      continue;
    }
    const request = fitRequestOf(row, lease, opts);
    if (request === null) {
      const outcome = await fail(db, row.id, leaseToken, "prompt_build_failed", { now });
      if (outcome !== "lost") ended.push(outcome);
      continue;
    }
    hashes.push({ id: row.id, leaseToken, sha256: request.sha256 });
    claimed.push({ ...job, llm: request.llm });
  }
  await storePromptHashes(db, hashes);
  return { jobs: claimed, ended, skipped };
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
        flowNode: jobs.flowNode,
        priority: jobs.priority,
        companyId: jobs.companyId,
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
        .returning(endedWithCompany);
      if (!ended) throw new Error(`job ${id} vanished while locked`);
      return { invalid: endedAttempts(tx, [ended])[0] as EndedAttempt };
    };
    const def = definitionOf(job.type);
    const parsed = def.result.safeParse(stripNul(result));
    if (!parsed.success) return invalid(parsed.error.message);
    const stored = parsed.data;
    await apply(tx, { ...job, result: stored }, now);
    await tx
      .update(jobs)
      .set({
        status: "done",
        result: def.discardResult ? null : stored,
        leaseToken: null,
        leaseExpiresAt: null,
        leasedBySession: null,
        updatedAt: now,
      })
      .where(eq(jobs.id, id));
    touchJobs(tx, [job]);
    return "ok";
  });
}

export async function fail(
  db: DbOrTx,
  id: string,
  leaseToken: string,
  error: string,
  opts: LeaseGuard & { retryAt?: Date; final?: boolean } = {},
): Promise<EndedAttempt | "lost"> {
  const now = opts.now ?? new Date();
  const [ended] = await db
    .update(jobs)
    .set(endAttempt(error, now, opts.retryAt, opts.final))
    .where(leaseHeld(id, leaseToken, now, opts.sessionId))
    .returning(endedWithCompany);
  return ended ? (endedAttempts(db, [ended])[0] as EndedAttempt) : "lost";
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
      leasedBySession: null,
      lastError: `released: ${reason}`,
      runAfter: plusSeconds(now, RELEASE_DELAY_SECONDS),
      updatedAt: now,
    })
    .where(leaseHeld(id, leaseToken, now, opts.sessionId))
    .returning({ id: jobs.id, type: jobs.type, companyId: jobs.companyId });
  if (!released) return "lost";
  touchJobs(db, [released]);
  return { id: released.id, type: released.type };
}

/** Ends the attempt of every leased job whose lease expired, skipping rows a completion holds. */
export async function reapExpired(db: DbOrTx, opts: Clock = {}): Promise<EndedAttempt[]> {
  const now = opts.now ?? new Date();
  const expired = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.status, "leased"), lte(jobs.leaseExpiresAt, now)))
    .for("update", { skipLocked: true });
  const rows = await db
    .update(jobs)
    .set(endAttempt(LEASE_EXPIRED, now))
    .where(and(inArray(jobs.id, expired), eq(jobs.status, "leased"), lte(jobs.leaseExpiresAt, now)))
    .returning(endedWithCompany);
  return endedAttempts(db, rows);
}
