import { createHash } from "node:crypto";
import { EMBED_MODEL, embedCapability, JOBS, modelId } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companyKeywords, jobs, settings, textEmbeddings } from "../db/schema";
import type { Applier } from "../jobs/appliers";
import { type DbOrTx, enqueueOnce, type Tx } from "../jobs/queue";
import { requestReevaluations } from "../reevaluation/mark";

const BATCH = 128;
const FAILED_JOB_TTL_MS = 7 * 86_400_000;
const LAST_SWEEP = "lastFailedEmbedSweep";
const SWEEP_OVERLAP_MS = 10 * 60_000;

const textsParam = (texts: string[]) => sql`${JSON.stringify(texts)}::jsonb`;

/** The sorted ids of the companies holding any of the texts as a keyword. */
async function holdersOf(tx: DbOrTx, texts: string[]): Promise<string[]> {
  if (texts.length === 0) return [];
  const rows = await tx.execute<{ company_id: string }>(sql`
    SELECT DISTINCT ${companyKeywords.companyId} AS company_id FROM ${companyKeywords}
    WHERE ${companyKeywords.text} IN (SELECT jsonb_array_elements_text(${textsParam(texts)}))
    ORDER BY 1`);
  return rows.map((r) => r.company_id);
}

/** Queues `embed_texts` jobs for the texts with no row for the current model, in batches of 128 sorted by code point, each once while it is active; returns the jobs queued. */
export async function queueMissingEmbeds(tx: DbOrTx, texts: string[], now: Date): Promise<number> {
  const unique = [...new Set(texts)];
  if (unique.length === 0) return 0;
  const model = modelId(EMBED_MODEL);
  const missing = await tx.execute<{ text: string }>(sql`
    SELECT t.text FROM jsonb_array_elements_text(${textsParam(unique)}) AS t(text)
    WHERE NOT EXISTS (SELECT 1 FROM ${textEmbeddings} e WHERE e.model = ${model} AND e.text = t.text)
    ORDER BY t.text COLLATE "C"`);
  let queued = 0;
  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH).map((r) => r.text);
    const digest = createHash("sha256").update(batch.join("\n")).digest("hex").slice(0, 16);
    const created = await enqueueOnce(
      tx,
      "embed_texts",
      { model, texts: batch },
      {
        now,
        idempotencyKey: `embed:${model}:${digest}`,
        requires: [embedCapability(EMBED_MODEL)],
      },
    );
    if (created) queued++;
  }
  return queued;
}

/** Stores a landed batch's vectors (a null one as failed at `now`) in code-point order, keeping rows already there, then marks the companies holding the texts it stored, in domain order. */
export const applyEmbedTexts: Applier = async (tx, job, now, ctx) => {
  const { model, texts } = JOBS.embed_texts.payload.parse(job.payload);
  const { vectors } = JOBS.embed_texts.result.parse(job.result);
  const rows = texts.slice(0, vectors.length).map((text, i) => {
    const vector = vectors[i];
    return { text, embedding: vector ? JSON.stringify(vector) : null };
  });
  const stored = await tx.execute<{ text: string; failed: boolean }>(sql`
    INSERT INTO ${textEmbeddings} (model, text, embedding, failed_at, failed_by_job)
    SELECT ${model}, r.text, r.embedding::vector,
      CASE WHEN r.embedding IS NULL THEN ${now.toISOString()}::timestamptz END, false
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(text text, embedding text)
    ORDER BY r.text COLLATE "C"
    ON CONFLICT DO NOTHING
    RETURNING text, embedding IS NULL AS failed`);
  const holders = await holdersOf(
    tx,
    stored.map((r) => r.text),
  );
  await requestReevaluations(tx, holders, now);
  ctx.logger.debug(
    {
      jobId: job.id,
      texts: texts.length,
      stored: stored.length,
      failed: stored.filter((r) => r.failed).length,
      marked: holders.length,
    },
    "embeds stored",
  );
};

/** Expires the rows recorded for failed jobs after 7 days and queues their held texts again, then records the texts of `embed_texts` jobs failed since 10 minutes before the last sweep (catching a failure committed just after it) as failed and marks their holders. Locks in order: expired rows (code-point order), new jobs, recorded rows, the sweep setting, then the marks last; its caller holds no company row. */
export async function recordFailedEmbeds(
  tx: Tx,
  now: Date,
): Promise<{ expired: number; recorded: number }> {
  const model = modelId(EMBED_MODEL);
  const at = sql`${now.toISOString()}::timestamptz`;
  const before = new Date(now.getTime() - FAILED_JOB_TTL_MS).toISOString();
  const expired = await tx.execute<{ text: string }>(sql`
    WITH locked AS (
      SELECT e.model, e.text FROM ${textEmbeddings} e
      WHERE e.failed_by_job AND e.failed_at < ${before}::timestamptz AND e.model = ${model}
      ORDER BY e.text COLLATE "C"
      FOR UPDATE
    )
    DELETE FROM ${textEmbeddings} d USING locked
    WHERE d.model = locked.model AND d.text = locked.text
    RETURNING d.text`);
  if (expired.length > 0) {
    const held = await tx.execute<{ text: string }>(sql`
      SELECT DISTINCT ${companyKeywords.text} AS text FROM ${companyKeywords}
      WHERE ${companyKeywords.text} IN (SELECT jsonb_array_elements_text(${textsParam(expired.map((r) => r.text))}))`);
    await queueMissingEmbeds(
      tx,
      held.map((r) => r.text),
      now,
    );
  }

  const [last] = await tx
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, LAST_SWEEP));
  const since =
    typeof last?.value === "string"
      ? sql`AND j.updated_at > ${new Date(Date.parse(last.value) - SWEEP_OVERLAP_MS).toISOString()}::timestamptz`
      : sql``;
  const recorded = await tx.execute<{ text: string }>(sql`
    INSERT INTO ${textEmbeddings} (model, text, embedding, failed_at, failed_by_job)
    SELECT f.model, f.text, NULL, ${at}, true
    FROM (
      SELECT DISTINCT j.payload->>'model' AS model, t.text
      FROM ${jobs} j CROSS JOIN LATERAL jsonb_array_elements_text(j.payload->'texts') AS t(text)
      WHERE j.type = 'embed_texts' AND j.status = 'failed' AND j.updated_at <= ${at} ${since}
    ) f
    ORDER BY f.model COLLATE "C", f.text COLLATE "C"
    ON CONFLICT DO NOTHING
    RETURNING text`);
  await tx
    .insert(settings)
    .values({ key: LAST_SWEEP, value: now.toISOString() })
    .onConflictDoUpdate({ target: settings.key, set: { value: now.toISOString() } });
  await requestReevaluations(
    tx,
    await holdersOf(
      tx,
      recorded.map((r) => r.text),
    ),
    now,
  );
  return { expired: expired.length, recorded: recorded.length };
}

/** Queues embeds for every keyword text without a row for the current model; returns the jobs queued. */
export async function queueAllMissingEmbeds(db: Db, now: Date): Promise<number> {
  const model = modelId(EMBED_MODEL);
  return db.transaction(async (tx) => {
    const rows = await tx.execute<{ text: string }>(sql`
      SELECT DISTINCT k.text FROM ${companyKeywords} k
      WHERE NOT EXISTS (SELECT 1 FROM ${textEmbeddings} e WHERE e.model = ${model} AND e.text = k.text)`);
    return queueMissingEmbeds(
      tx,
      rows.map((r) => r.text),
      now,
    );
  });
}
