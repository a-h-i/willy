import { type Logger, silentLogger } from "@willy/shared/log";
import { sql } from "drizzle-orm";
import { sweepSessions } from "./auth/sessions";
import type { Db } from "./db/client";
import { type CronFailure, fireDueCrons } from "./engine/crons";
import { sweepAttachments } from "./entries/sweep";
import { errorMessage, type IssueRecorder, noIssues, recordExpiredLeases } from "./issues/record";
import { sweepIssues } from "./issues/sweep";
import { type EndedAttempt, reapExpired } from "./jobs/queue";
import { recordWorkerSessionsEnded, WorkerSessionEnd } from "./metrics";
import { sweepRobots } from "./robots/store";
import type { ObjectStore } from "./storage/store";
import { sweepWorkerSessions } from "./workers/sessions";

/** Advisory lock key held by the instance that runs a tick. */
export const SCHEDULER_LOCK_KEY = 7_340_051;

export interface TickResult {
  reaped: number;
  expired: EndedAttempt[];
  sessionsExpired: number;
  sessionsPruned: number;
  cronFailures: CronFailure[];
}

/** Runs one scheduler pass under the advisory lock; returns zeros when another instance holds the lock. */
export async function tick(db: Db, now: Date, logger: Logger = silentLogger): Promise<TickResult> {
  return db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(${SCHEDULER_LOCK_KEY}::bigint) AS locked`,
    );
    if (!lock?.locked) {
      return { reaped: 0, expired: [], sessionsExpired: 0, sessionsPruned: 0, cronFailures: [] };
    }
    const swept = await sweepWorkerSessions(tx, now);
    const expired = await reapExpired(tx, { now, logger });
    const cronFailures = await fireDueCrons(tx, now, logger);
    return {
      cronFailures,
      reaped: expired.length,
      expired,
      sessionsExpired: swept.expired,
      sessionsPruned: swept.pruned,
    };
  });
}

export interface SweepResult {
  issuesResolved: number;
  issuesDeleted: number;
  sessionsDeleted: number;
  robotsDeleted: number;
  attachmentsDeleted: number;
}

/** Runs the issue retention, expired-session, robots-cache and attachment sweeps. */
export async function runSweeps(
  db: Db,
  now: Date,
  issues: IssueRecorder = noIssues,
  opts: { storage?: ObjectStore | null } = {},
): Promise<SweepResult> {
  const retention = await sweepIssues(db, now);
  const sessionsDeleted = await sweepSessions(db, now);
  const robotsDeleted = await sweepRobots(db, now);
  const purged = await sweepAttachments(db, opts.storage ?? null, now, issues);
  return {
    issuesResolved: retention.resolved,
    issuesDeleted: retention.deleted,
    sessionsDeleted,
    robotsDeleted,
    attachmentsDeleted: purged.deleted,
  };
}

/** Runs a tick and its sweeps now and then every interval, skipping a run while the previous one runs. */
export function startScheduler(
  db: Db,
  opts: {
    intervalMs?: number;
    now?: () => Date;
    logger?: Logger;
    issues?: IssueRecorder;
    storage?: ObjectStore | null;
  } = {},
): { stop(): void } {
  const {
    intervalMs = 30_000,
    now = () => new Date(),
    logger = silentLogger,
    issues = noIssues,
    storage = null,
  } = opts;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const at = now();
      const ticked = await tick(db, at, logger);
      await recordExpiredLeases(issues, ticked.expired);
      for (const { pipelineId, nodeId, message } of ticked.cronFailures) {
        await issues.record({
          level: "error",
          source: "api",
          kind: "scheduler",
          message: `cron ${nodeId} of pipeline ${pipelineId}: ${message}`,
        });
      }
      const { sessionsExpired, sessionsPruned } = ticked;
      recordWorkerSessionsEnded(WorkerSessionEnd.Expired, sessionsExpired);
      if (sessionsExpired > 0 || sessionsPruned > 0) {
        logger.debug({ sessionsExpired, sessionsPruned }, "worker session sweep");
      }
      const swept = await runSweeps(db, at, issues, { storage });
      if (swept.attachmentsDeleted > 0) {
        logger.debug({ attachmentsDeleted: swept.attachmentsDeleted }, "attachment sweep");
      }
    } catch (err) {
      await issues.record({
        level: "error",
        source: "api",
        kind: "scheduler",
        message: errorMessage(err),
        err,
      });
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(run, intervalMs);
  return { stop: () => clearInterval(timer) };
}
