import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, lte, or, sql } from "drizzle-orm";
import type { Db } from "./db/client";
import { companies, settings, sources } from "./db/schema";
import { startEnrichment } from "./enrich/chain";
import { enqueue, JobValidationError, reapExpired, type Tx } from "./jobs/queue";
import { sweepLeadRanks } from "./leads/rank-sweep";
import { sweepSettledFits } from "./qualify/sweep";
import { sweepRules } from "./rules/sweep";

/** Advisory lock key held by the instance that runs a tick. */
export const SCHEDULER_LOCK_KEY = 7_340_051;

const REFRESH_AFTER_DAYS = 30;
const REFRESH_DAILY_CAP = 50;
const LAST_REFRESH_DAY = "lastRefreshDay";

export interface TickResult {
  sourcesQueued: number;
  reaped: number;
  refreshed: number;
}

async function queueDueSources(tx: Tx, now: Date, logger: Logger): Promise<number> {
  const due = await tx
    .select({ id: sources.id, kind: sources.kind, config: sources.config })
    .from(sources)
    .where(
      and(
        eq(sources.enabled, true),
        or(
          sql`${sources.lastRunAt} IS NULL`,
          lte(
            sql`${sources.lastRunAt} + ${sources.intervalMinutes} * interval '1 minute'`,
            sql`${now.toISOString()}::timestamptz`,
          ),
        ),
      ),
    );
  let queued = 0;
  for (const source of due) {
    try {
      const { created } = await enqueue(
        tx,
        "source_run",
        { sourceId: source.id, kind: source.kind, config: source.config },
        { now, idempotencyKey: `source:${source.id}` },
      );
      if (!created) continue;
      await tx.update(sources).set({ lastRunAt: now }).where(eq(sources.id, source.id));
      queued++;
    } catch (err) {
      if (!(err instanceof JobValidationError)) throw err;
      logger.warn({ err, sourceId: source.id }, "scheduler: source has an invalid run payload");
    }
  }
  return queued;
}

async function refreshStaleCompanies(tx: Tx, now: Date): Promise<number> {
  const today = now.toISOString().slice(0, 10);
  const [marker] = await tx
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, LAST_REFRESH_DAY));
  if (marker?.value === today) return 0;
  const lastActivity = sql`coalesce(greatest(${companies.lastEnrichedAt}, ${companies.enrichRequestedAt}), ${companies.firstSeenAt})`;
  const cutoff = new Date(now.getTime() - REFRESH_AFTER_DAYS * 86_400_000);
  const stale = await tx
    .select({ id: companies.id, domain: companies.domain, name: companies.name })
    .from(companies)
    .where(sql`${lastActivity} < ${cutoff.toISOString()}::timestamptz`)
    .orderBy(asc(lastActivity))
    .limit(REFRESH_DAILY_CAP);
  // Domain order matches the source_run applier, so both lock company rows in the same order.
  stale.sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
  for (const company of stale) await startEnrichment(tx, company, now);
  await tx
    .insert(settings)
    .values({ key: LAST_REFRESH_DAY, value: today })
    .onConflictDoUpdate({ target: settings.key, set: { value: today } });
  return stale.length;
}

/** Runs one scheduler pass under the advisory lock; returns zeros when another instance holds it. */
export async function tick(db: Db, now: Date, logger: Logger = silentLogger): Promise<TickResult> {
  return db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(${SCHEDULER_LOCK_KEY}::bigint) AS locked`,
    );
    if (!lock?.locked) return { sourcesQueued: 0, reaped: 0, refreshed: 0 };
    const sourcesQueued = await queueDueSources(tx, now, logger);
    const reaped = await reapExpired(tx, { now });
    const refreshed = await refreshStaleCompanies(tx, now);
    return { sourcesQueued, reaped, refreshed };
  });
}

export interface SweepResult {
  rulesEvaluated: number;
  fitsQueued: number;
  ranksRefreshed: number;
}

/** Runs the per-company sweeps that follow a tick, each company in its own transaction. */
export async function runSweeps(db: Db, now: Date, logger: Logger): Promise<SweepResult> {
  const rulesEvaluated = await sweepRules(db, now, logger);
  const fitsQueued = await sweepSettledFits(db, now, logger);
  const ranksRefreshed = await sweepLeadRanks(db, now, logger);
  return { rulesEvaluated, fitsQueued, ranksRefreshed };
}

/** Runs a tick and its sweeps now and then every interval, skipping a run while the previous one runs. */
export function startScheduler(
  db: Db,
  opts: { intervalMs?: number; now?: () => Date; logger?: Logger } = {},
): { stop(): void } {
  const { intervalMs = 30_000, now = () => new Date(), logger = silentLogger } = opts;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const at = now();
      await tick(db, at, logger);
      await runSweeps(db, at, logger);
    } catch (err) {
      logger.error({ err }, "scheduler tick failed");
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(run, intervalMs);
  return { stop: () => clearInterval(timer) };
}
