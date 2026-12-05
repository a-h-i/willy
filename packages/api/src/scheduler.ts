import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, lte, ne, or, sql } from "drizzle-orm";
import { sweepSessions } from "./auth/sessions";
import { queueCloudRefreshes } from "./cloud/ranges";
import type { Db } from "./db/client";
import { companies, jobs, settings, sources } from "./db/schema";
import {
  POSTS_SWEEP_COMPANIES,
  sweepPosts,
  sweepTenders,
  TENDER_SWEEP_COMPANIES,
} from "./enrich/retention";
import { sweepAttachments } from "./entries/sweep";
import { BACKFILL_PRIORITY } from "./flows/backfill";
import { enqueueStep } from "./flows/enqueue";
import { startEnrich } from "./flows/enrich";
import { recordFailedEmbeds, sweepUnheldEmbeds } from "./industry/embeds";
import { errorMessage, type IssueRecorder, noIssues, recordExpiredLeases } from "./issues/record";
import { sweepIssues } from "./issues/sweep";
import { type EndedAttempt, enqueue, JobValidationError, reapExpired, type Tx } from "./jobs/queue";
import { sweepLeadRanks } from "./leads/rank-sweep";
import { recordWorkerSessionsEnded, WorkerSessionEnd } from "./metrics";
import { sweepSettledFits } from "./qualify/sweep";
import { researchPass } from "./research/pass";
import { recordResearchFailures } from "./research/store";
import { sweepRobots } from "./robots/store";
import { sweepRules } from "./rules/sweep";
import { SOURCE_RUN_PRIORITY } from "./sources/repo";
import { sourceRunPayload } from "./sources/tenders";
import type { ObjectStore } from "./storage/store";
import { sweepWorkerSessions } from "./workers/sessions";

/** Advisory lock key held by the instance that runs a tick. */
export const SCHEDULER_LOCK_KEY = 7_340_051;

const REFRESH_AFTER_DAYS = 30;
const REFRESH_DAILY_CAP = 50;
const LAST_REFRESH_DAY = "lastRefreshDay";

export const BACKFILL_DAILY_CAP = 200;
const LAST_M11_BACKFILL_DAY = "lastM11BackfillDay";
const M11_BACKFILL_DONE = "m11BackfillDone";
const M11_BACKFILL_BEFORE = "m11BackfillBefore";

/** A source skipped because its run payload is invalid. */
export interface InvalidSource {
  sourceId: string;
  error: string;
}

export interface TickResult {
  sourcesQueued: number;
  reaped: number;
  refreshed: number;
  expired: EndedAttempt[];
  invalidSources: InvalidSource[];
  sessionsExpired: number;
  sessionsPruned: number;
}

interface QueuedSource {
  id: string;
  name: string;
}

async function queueDueSources(
  tx: Tx,
  now: Date,
): Promise<{ queued: QueuedSource[]; invalid: InvalidSource[] }> {
  const due = await tx
    .select({
      id: sources.id,
      name: sources.name,
      kind: sources.kind,
      config: sources.config,
      cursorAt: sources.cursorAt,
    })
    .from(sources)
    .where(
      and(
        eq(sources.enabled, true),
        ne(sources.kind, "manual"),
        or(
          sql`${sources.lastRunAt} IS NULL`,
          lte(
            sql`${sources.lastRunAt} + ${sources.intervalMinutes} * interval '1 minute'`,
            sql`${now.toISOString()}::timestamptz`,
          ),
        ),
      ),
    );
  const queued: QueuedSource[] = [];
  const invalid: InvalidSource[] = [];
  for (const source of due) {
    try {
      const { created } = await enqueue(tx, "source_run", sourceRunPayload(source, now), {
        now,
        idempotencyKey: `source:${source.id}`,
        priority: SOURCE_RUN_PRIORITY,
      });
      if (!created) continue;
      await tx.update(sources).set({ lastRunAt: now }).where(eq(sources.id, source.id));
      queued.push({ id: source.id, name: source.name });
    } catch (err) {
      if (!(err instanceof JobValidationError)) throw err;
      invalid.push({ sourceId: source.id, error: err.message });
    }
  }
  return { queued, invalid };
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
  for (const company of stale) await startEnrich(tx, company, now);
  await tx
    .insert(settings)
    .values({ key: LAST_REFRESH_DAY, value: today })
    .onConflictDoUpdate({ target: settings.key, set: { value: today } });
  return stale.length;
}

/** Once a day, queues the crawl and the Wikidata lookup of up to 200 companies first seen before the backfill time (`m11BackfillBefore`, written by the first call) that lack either, in domain byte order; their landings mark the pass. Returns how many; a run that picks none records `m11BackfillDone` and later calls return 0 at once. A crawl is due when `enrich_requested_at` predates the backfill time or is null, a lookup when the company has no `wikidata_lookup` job created since. Locks in order: the day marker row FOR UPDATE (a second caller waits and finds the day done), then the companies (domain order, by `startEnrich`) and their jobs; it takes no mark rows. */
export async function backfillM11(
  tx: Tx,
  now: Date,
  logger: Logger = silentLogger,
): Promise<number> {
  const today = now.toISOString().slice(0, 10);
  const [done] = await tx.select().from(settings).where(eq(settings.key, M11_BACKFILL_DONE));
  if (done) return 0;
  await tx.execute(
    sql`INSERT INTO ${settings} (key, value) VALUES (${LAST_M11_BACKFILL_DAY}, '""'::jsonb) ON CONFLICT (key) DO NOTHING`,
  );
  const [marker] = await tx
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, LAST_M11_BACKFILL_DAY))
    .for("update");
  if (marker?.value === today) return 0;
  await tx
    .insert(settings)
    .values({ key: M11_BACKFILL_BEFORE, value: now.toISOString() })
    .onConflictDoNothing();
  const [stored] = await tx
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, M11_BACKFILL_BEFORE));
  const before = new Date(String(stored?.value));
  const at = sql`${before.toISOString()}::timestamptz`;
  const needsLookup = sql`NOT EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.companyId} = ${companies.id}
    AND ${jobs.type} = 'wikidata_lookup' AND ${jobs.createdAt} >= ${at})`;
  const needsCrawl = sql`(${companies.enrichRequestedAt} IS NULL OR ${companies.enrichRequestedAt} < ${at})`;
  const picked = await tx
    .select({
      id: companies.id,
      domain: companies.domain,
      crawl: sql<boolean>`${needsCrawl}`,
      lookup: sql<boolean>`${needsLookup}`,
    })
    .from(companies)
    .where(sql`${companies.firstSeenAt} < ${at} AND (${needsCrawl} OR ${needsLookup})`)
    .orderBy(sql`${companies.domain} COLLATE "C"`)
    .limit(BACKFILL_DAILY_CAP);
  for (const company of picked) {
    logger.debug(
      { companyId: company.id, crawl: company.crawl, lookup: company.lookup },
      "m11 backfill company",
    );
    if (company.crawl) await startEnrich(tx, company, now, BACKFILL_PRIORITY);
    if (company.lookup) {
      await enqueueStep(
        tx,
        company,
        "wikidata",
        "wikidata_lookup",
        { domain: company.domain },
        now,
        { priority: BACKFILL_PRIORITY },
      );
    }
  }
  await tx.update(settings).set({ value: today }).where(eq(settings.key, LAST_M11_BACKFILL_DAY));
  if (picked.length === 0) {
    await tx.insert(settings).values({ key: M11_BACKFILL_DONE, value: true }).onConflictDoNothing();
  }
  return picked.length;
}

/** Runs one scheduler pass under the advisory lock, then the failed-embed sweep in its own transaction; returns zeros when another instance holds the lock. */
export async function tick(db: Db, now: Date, logger: Logger = silentLogger): Promise<TickResult> {
  const { result, queued, locked } = await db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(${SCHEDULER_LOCK_KEY}::bigint) AS locked`,
    );
    if (!lock?.locked) {
      const idle = {
        sourcesQueued: 0,
        reaped: 0,
        refreshed: 0,
        expired: [],
        invalidSources: [],
        sessionsExpired: 0,
        sessionsPruned: 0,
      };
      return { result: idle, queued: [], locked: false };
    }
    const swept = await sweepWorkerSessions(tx, now);
    const sources = await queueDueSources(tx, now);
    const refreshed = await refreshStaleCompanies(tx, now);
    await queueCloudRefreshes(tx, now);
    const expired = await reapExpired(tx, { now });
    const result: TickResult = {
      sourcesQueued: sources.queued.length,
      reaped: expired.length,
      refreshed,
      expired,
      invalidSources: sources.invalid,
      sessionsExpired: swept.expired,
      sessionsPruned: swept.pruned,
    };
    return { result, queued: sources.queued, locked: true };
  });
  // Its own transaction: it takes mark rows, which must never wait while the tick holds company rows.
  if (locked) await db.transaction((tx) => recordFailedEmbeds(tx, now, logger));
  // Its own transaction, for the same reason: it locks company rows.
  if (locked) {
    const backfilled = await db.transaction((tx) => backfillM11(tx, now, logger));
    if (backfilled > 0) logger.info({ companies: backfilled }, "m11 backfill queued companies");
  }
  for (const source of queued) {
    logger.info({ sourceId: source.id, sourceName: source.name }, "scheduler queued a source");
  }
  return result;
}

export interface SweepResult {
  postsDeleted: number;
  tendersDeleted: number;
  rulesEvaluated: number;
  fitsQueued: number;
  ranksRefreshed: number;
  issuesResolved: number;
  issuesDeleted: number;
  sessionsDeleted: number;
  robotsDeleted: number;
  attachmentsDeleted: number;
  embedsDeleted: number;
  researchFailed: number;
}

/** Records failed research, then runs the per-company sweeps that follow a tick (post and tender retention first), each company in its own transaction, then the issue retention, expired-session, attachment and unheld-embed sweeps. */
export async function runSweeps(
  db: Db,
  now: Date,
  issues: IssueRecorder = noIssues,
  opts: { storage?: ObjectStore | null; logger?: Logger } = {},
): Promise<SweepResult> {
  const logger = opts.logger ?? silentLogger;
  const researchFailed = await recordResearchFailures(db, now);
  const postsDeleted = await sweepPosts(db, now, POSTS_SWEEP_COMPANIES, issues, logger);
  const tendersDeleted = await sweepTenders(db, now, TENDER_SWEEP_COMPANIES, issues, logger);
  const rulesEvaluated = await sweepRules(db, now, issues, undefined, logger);
  const fitsQueued = await sweepSettledFits(db, now, issues, undefined, logger);
  const ranksRefreshed = await sweepLeadRanks(db, now, issues);
  const retention = await sweepIssues(db, now);
  const sessionsDeleted = await sweepSessions(db, now);
  const robotsDeleted = await sweepRobots(db, now);
  const purged = await sweepAttachments(db, opts.storage ?? null, now, issues);
  const embedsDeleted = await sweepUnheldEmbeds(db, now, logger);
  return {
    postsDeleted,
    tendersDeleted,
    rulesEvaluated,
    fitsQueued,
    ranksRefreshed,
    issuesResolved: retention.resolved,
    issuesDeleted: retention.deleted,
    sessionsDeleted,
    robotsDeleted,
    attachmentsDeleted: purged.deleted,
    embedsDeleted,
    researchFailed,
  };
}

/** Records what a committed tick reaped or skipped. */
async function recordTick(issues: IssueRecorder, result: TickResult): Promise<void> {
  await recordExpiredLeases(issues, result.expired);
  for (const { sourceId, error } of result.invalidSources) {
    await issues.record({
      level: "warning",
      source: "api",
      kind: "scheduler:source",
      message: `source has an invalid run payload: ${error}`,
      detail: { sourceId },
    });
  }
}

/** How often the scheduler runs the research pass. */
export const RESEARCH_PASS_MS = 3_600_000;

/** Runs a tick and its sweeps now and then every interval, and the research pass when an hour has passed since its last, skipping a run while the previous one runs. */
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
  let researchedAt: Date | null = null;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const at = now();
      const ticked = await tick(db, at, logger);
      await recordTick(issues, ticked);
      const { sessionsExpired, sessionsPruned } = ticked;
      recordWorkerSessionsEnded(WorkerSessionEnd.Expired, sessionsExpired);
      if (sessionsExpired > 0 || sessionsPruned > 0) {
        logger.debug({ sessionsExpired, sessionsPruned }, "worker session sweep");
      }
      const swept = await runSweeps(db, at, issues, { storage, logger });
      if (swept.postsDeleted > 0) {
        logger.debug({ postsDeleted: swept.postsDeleted }, "post retention sweep");
      }
      if (swept.tendersDeleted > 0) {
        logger.debug({ tendersDeleted: swept.tendersDeleted }, "tender retention sweep");
      }
      if (swept.researchFailed > 0) {
        logger.debug({ researchFailed: swept.researchFailed }, "research failure sweep");
      }
      if (swept.attachmentsDeleted > 0) {
        logger.debug({ attachmentsDeleted: swept.attachmentsDeleted }, "attachment sweep");
      }
      if (researchedAt === null || at.getTime() - researchedAt.getTime() >= RESEARCH_PASS_MS) {
        researchedAt = at;
        await researchPass(db, at, undefined, { issues, logger });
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
