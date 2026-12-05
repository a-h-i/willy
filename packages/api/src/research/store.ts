import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import { companies, companyResearch, flowRuns, jobs } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";

export type ResearchRow = typeof companyResearch.$inferSelect;

/** Attempts kept per company beyond the latest brief and the attempts the retry count reads. */
const KEEP_LAST = 3;
const MAX_REASON = 200;
/** At most one skip row per company in this period. */
const SKIP_EVERY_MS = 86_400_000;

const newestFirst = [
  desc(companyResearch.finishedAt),
  desc(companyResearch.createdAt),
  desc(companyResearch.id),
];

/** The company's current brief: its latest `done` attempt. */
export async function currentBrief(db: DbOrTx, companyId: string): Promise<ResearchRow | null> {
  const [row] = await db
    .select()
    .from(companyResearch)
    .where(and(eq(companyResearch.companyId, companyId), eq(companyResearch.status, "done")))
    .orderBy(...newestFirst)
    .limit(1);
  return row ?? null;
}

/** The company's latest research attempt of any status. */
export async function latestAttempt(db: DbOrTx, companyId: string): Promise<ResearchRow | null> {
  const [row] = await db
    .select()
    .from(companyResearch)
    .where(eq(companyResearch.companyId, companyId))
    .orderBy(...newestFirst)
    .limit(1);
  return row ?? null;
}

/** Records a skipped attempt unless the latest attempt is the same skip or the company had a skip within the last day; a timed-out skip, whose `jobId` names the job it ended, is not deduplicated by reason. */
export async function recordSkip(
  tx: Tx,
  companyId: string,
  reason: "disqualified" | "no_worker",
  model: { provider: string; model: string },
  now: Date,
  jobId?: string,
): Promise<void> {
  const latest = await latestAttempt(tx, companyId);
  if (jobId === undefined && latest?.status === "skipped" && latest.reason === reason) return;
  const since = new Date(now.getTime() - SKIP_EVERY_MS).toISOString();
  const [recent] = await tx
    .select({ id: companyResearch.id })
    .from(companyResearch)
    .where(
      and(
        eq(companyResearch.companyId, companyId),
        eq(companyResearch.status, "skipped"),
        sql`${companyResearch.finishedAt} > ${since}::timestamptz`,
      ),
    )
    .limit(1);
  if (recent) return;
  await tx.insert(companyResearch).values({
    companyId,
    jobId: jobId ?? null,
    status: "skipped",
    reason,
    provider: model.provider,
    model: model.model,
    createdAt: now,
    finishedAt: now,
  });
  touch(tx, { kind: "lead", companyId });
  await pruneResearch(tx, [companyId]);
}

/** Records a failed attempt that never became a job, with its reason. */
export async function recordFailure(
  tx: Tx,
  companyId: string,
  reason: string,
  model: { provider: string; model: string },
  now: Date,
): Promise<void> {
  await tx.insert(companyResearch).values({
    companyId,
    status: "failed",
    reason: reason.slice(0, MAX_REASON),
    provider: model.provider,
    model: model.model,
    createdAt: now,
    finishedAt: now,
  });
  touch(tx, { kind: "lead", companyId });
  await pruneResearch(tx, [companyId]);
}

/** Where the company's retry window starts: after both its latest brief and its latest run's start; null when it has neither. */
export const windowStart = (companyId: SQL) => sql`greatest(
  (SELECT max(w.finished_at) FROM ${companyResearch} w
    WHERE w.company_id = ${companyId} AND w.status = 'done'),
  (SELECT f.started_at FROM ${flowRuns} f WHERE f.company_id = ${companyId}))`;

/** Records a `failed` attempt, with the job's last error as its reason, for up to `limit` failed research jobs inside their company's retry window that have none, then prunes those companies; returns the rows recorded. */
export async function recordResearchFailures(db: DbOrTx, now: Date, limit = 200): Promise<number> {
  const rows = await db.execute<{ companyId: string }>(sql`
    INSERT INTO ${companyResearch} (company_id, job_id, status, reason, provider, model,
      prompt_version, prompt_hash, service_slugs, created_at, finished_at)
    SELECT j.company_id, j.id, 'failed', left(coalesce(j.last_error, 'failed'), ${MAX_REASON}),
      j.payload->'model'->>'provider', j.payload->'model'->>'model',
      j.payload->'prompt'->>'version', j.payload->>'promptHash',
      coalesce(j.payload->'serviceSlugs', '[]'::jsonb), j.created_at, j.updated_at
    FROM ${jobs} j
    JOIN ${companies} c ON c.id = j.company_id
    WHERE j.type = 'research' AND j.status = 'failed'
      AND j.payload->'model' IS NOT NULL
      AND j.updated_at <= ${now.toISOString()}::timestamptz
      AND j.updated_at > coalesce(${windowStart(sql`j.company_id`)}, '-infinity'::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM ${companyResearch} r WHERE r.job_id = j.id)
    ORDER BY j.updated_at
    LIMIT ${limit}
    ON CONFLICT (job_id) DO NOTHING
    RETURNING company_id AS "companyId"`);
  const recorded = [...new Set(rows.map((r) => r.companyId))];
  for (const companyId of recorded) touch(db, { kind: "lead", companyId });
  if (recorded.length > 0) await pruneResearch(db, recorded);
  return rows.length;
}

/** Deletes each of these companies' attempts but its latest brief, the attempts inside its retry window, and its last three; returns the rows deleted. */
export async function pruneResearch(db: DbOrTx, companyIds: string[]): Promise<number> {
  if (companyIds.length === 0) return 0;
  const order = sql`ORDER BY r.finished_at DESC, r.created_at DESC, r.id DESC`;
  const deleted = await db.execute(sql`
    WITH ranked AS (
      SELECT r.id, r.company_id, r.status, r.finished_at,
        row_number() OVER (PARTITION BY r.company_id ${order}) AS nth,
        row_number() OVER (PARTITION BY r.company_id, r.status = 'done' ${order}) AS nth_of_status
      FROM ${companyResearch} r
      WHERE r.company_id = ANY(${`{${companyIds.join(",")}}`}::uuid[])
    )
    DELETE FROM ${companyResearch} d
    USING ranked k
    WHERE d.id = k.id
      AND k.nth > ${KEEP_LAST}
      AND NOT (k.status = 'done' AND k.nth_of_status = 1)
      AND k.finished_at <= ${windowStart(sql`k.company_id`)}`);
  return deleted.count;
}
