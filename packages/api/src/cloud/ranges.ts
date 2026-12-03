import { areaOf, CloudProviderSchema, JOBS } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import { cloudRangeState, cloudRanges } from "../db/schema";
import type { ApplyContext } from "../jobs/after-commit";
import type { AppliedJob } from "../jobs/appliers";
import { enqueueOnce, type Tx } from "../jobs/queue";
import { CloudRefreshOutcome, recordCloudRefresh } from "../metrics";
import { requestReevaluations } from "../reevaluation/mark";
import { cloudMatchChanged } from "./match";

const INSERT_CHUNK = 2_000;
const DAY_MS = 86_400_000;
const REFRESH_AFTER_MS = 7 * DAY_MS;
const RETRY_AFTER_MS = DAY_MS;

/** Stores a provider's ranges under its state row's lock: a newer version replaces its rows and marks the companies whose matches of them changed for a merge with fits held (their mark rows locked after the ranges, in domain order); the same or an older one only marks it checked. */
export async function applyCloudRanges(
  tx: Tx,
  job: AppliedJob,
  now: Date,
  ctx: ApplyContext,
): Promise<void> {
  const { provider, version, ranges } = JOBS.cloud_ranges.result.parse(job.result);
  await tx
    .insert(cloudRangeState)
    .values({ provider, version: "", checkedAt: now, changedAt: now })
    .onConflictDoNothing();
  const [state] = await tx
    .select({ version: cloudRangeState.version })
    .from(cloudRangeState)
    .where(eq(cloudRangeState.provider, provider))
    .for("update");
  const changed = BigInt(version) > BigInt(state?.version || "0");
  let marked = 0;
  if (changed) {
    await tx.delete(cloudRanges).where(eq(cloudRanges.provider, provider));
    for (let i = 0; i < ranges.length; i += INSERT_CHUNK) {
      const rows = ranges.slice(i, i + INSERT_CHUNK).map((range) => ({
        provider,
        ...range,
        area: areaOf(provider, range.region),
      }));
      await tx.insert(cloudRanges).values(rows);
    }
    const ids = await cloudMatchChanged(tx, provider);
    await requestReevaluations(tx, ids, now, { merge: true, holdFits: true });
    marked = ids.length;
  }
  await tx
    .update(cloudRangeState)
    .set(changed ? { version, checkedAt: now, changedAt: now } : { checkedAt: now })
    .where(eq(cloudRangeState.provider, provider));
  const outcome = changed ? CloudRefreshOutcome.Changed : CloudRefreshOutcome.Unchanged;
  ctx.logger.info(
    { provider, outcome, version, ranges: ranges.length, marked },
    "cloud ranges refreshed",
  );
  ctx.afterCommit(() => recordCloudRefresh(provider, outcome));
}

/** Queues a refresh for each provider unchecked for 7 days, unless one was queued for it in the last day. */
export async function queueCloudRefreshes(tx: Tx, now: Date): Promise<void> {
  const providers = sql.join(
    CloudProviderSchema.options.map((p) => sql`(${p})`),
    sql`, `,
  );
  const staleBefore = new Date(now.getTime() - REFRESH_AFTER_MS).toISOString();
  const queuedSince = new Date(now.getTime() - RETRY_AFTER_MS).toISOString();
  const due = await tx.execute<{ provider: string }>(sql`
    SELECT p.provider FROM (VALUES ${providers}) AS p(provider)
    LEFT JOIN ${cloudRangeState} s ON s.provider = p.provider
    WHERE (s.provider IS NULL OR s.checked_at <= ${staleBefore}::timestamptz)
      AND NOT EXISTS (
        SELECT 1 FROM jobs j
        WHERE j.type = 'cloud_ranges' AND j.created_at > ${queuedSince}::timestamptz
          AND j.payload->>'provider' = p.provider)
    ORDER BY p.provider`);
  for (const { provider } of due) {
    await enqueueOnce(
      tx,
      "cloud_ranges",
      { provider },
      { now, idempotencyKey: `cloud_ranges:${provider}` },
    );
  }
}
