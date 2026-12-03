import { createHash } from "node:crypto";
import {
  ANCHOR_TEXT_SEPARATOR,
  EMBED_MODEL,
  type EmbedStatus,
  embedCapability,
  JOBS,
  modelId,
} from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, count, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  companyKeywords,
  industryAnchors,
  jobs,
  settings,
  textEmbeddings,
  workerSessions,
  workers,
} from "../db/schema";
import type { Applier } from "../jobs/appliers";
import { type DbOrTx, enqueueOnce, type Tx } from "../jobs/queue";
import { requestReevaluations } from "../reevaluation/mark";
import { liveSession } from "../workers/live";
import { anyAnchorText, rematchAll } from "./match";

const BATCH = 128;
const FAILED_JOB_TTL_MS = 7 * 86_400_000;
const LAST_SWEEP = "lastFailedEmbedSweep";
const LAST_UNHELD_SWEEP_DAY = "lastUnheldEmbedSweepDay";
const SWEEP_OVERLAP_MS = 10 * 60_000;

const textsParam = (texts: string[]) => sql`${JSON.stringify(texts)}::jsonb`;

/** The embedded texts of the non-archived anchors. */
const liveAnchorTexts = sql`
  SELECT ${industryAnchors.label} || ${ANCHOR_TEXT_SEPARATOR} || ${industryAnchors.description}
  FROM ${industryAnchors} WHERE ${industryAnchors.archivedAt} IS NULL`;

/** Marks for a pass the companies the stored texts can change: every company whose tags no longer match when one is a non-archived anchor's text, else the texts' holders; one mark statement, so the rows lock in domain order. */
async function markAfterStored(
  tx: Tx,
  texts: string[],
  now: Date,
  logger: Logger,
): Promise<number> {
  if (await anyAnchorText(tx, texts)) return rematchAll(tx, now, logger);
  const holders = await holdersOf(tx, texts);
  await requestReevaluations(tx, holders, now);
  return holders.length;
}

/** The sorted ids of the companies holding any of the texts as a keyword. */
async function holdersOf(tx: DbOrTx, texts: string[]): Promise<string[]> {
  if (texts.length === 0) return [];
  const rows = await tx.execute<{ company_id: string }>(sql`
    SELECT DISTINCT ${companyKeywords.companyId} AS company_id FROM ${companyKeywords}
    WHERE ${companyKeywords.text} IN (SELECT jsonb_array_elements_text(${textsParam(texts)}))
    ORDER BY 1`);
  return rows.map((r) => r.company_id);
}

/** Whether the text has a row for the current model, a failed one included. */
export async function hasEmbedRow(tx: DbOrTx, text: string): Promise<boolean> {
  const [row] = await tx
    .select({ text: textEmbeddings.text })
    .from(textEmbeddings)
    .where(and(eq(textEmbeddings.model, modelId(EMBED_MODEL)), eq(textEmbeddings.text, text)));
  return row !== undefined;
}

/** Queues `embed_texts` jobs at `priority` for the texts with no row for the current model, in batches of 128 sorted by code point, each once while it is active; returns the jobs queued. */
export async function queueMissingEmbeds(
  tx: DbOrTx,
  texts: string[],
  now: Date,
  priority = 0,
): Promise<number> {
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
        priority,
        idempotencyKey: `embed:${model}:${digest}`,
        requires: [embedCapability(EMBED_MODEL)],
      },
    );
    if (created) queued++;
  }
  return queued;
}

/** Stores a landed batch's vectors (a null one as failed at `now`) in code-point order, keeping rows already there, then re-matches every company when it stored a non-archived anchor's text, else marks the companies holding the texts it stored, in domain order. */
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
  const marked = await markAfterStored(
    tx,
    stored.map((r) => r.text),
    now,
    ctx.logger,
  );
  ctx.logger.debug(
    {
      jobId: job.id,
      texts: texts.length,
      stored: stored.length,
      failed: stored.filter((r) => r.failed).length,
      marked,
    },
    "embeds stored",
  );
};

/** Expires the rows recorded for failed jobs after 7 days and queues their texts again while a keyword or non-archived anchor holds them, then records the texts of `embed_texts` jobs failed since 10 minutes before the last sweep (catching a failure committed just after it) as failed and marks the companies they can change. Locks in order: expired rows (code-point order), new jobs, recorded rows, the sweep setting, then the marks last; its caller holds no company row. */
export async function recordFailedEmbeds(
  tx: Tx,
  now: Date,
  logger: Logger = silentLogger,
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
      SELECT t.text FROM jsonb_array_elements_text(${textsParam(expired.map((r) => r.text))}) AS t(text)
      WHERE t.text IN (SELECT ${companyKeywords.text} FROM ${companyKeywords})
        OR t.text IN (${liveAnchorTexts})`);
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
  await markAfterStored(
    tx,
    recorded.map((r) => r.text),
    now,
    logger,
  );
  return { expired: expired.length, recorded: recorded.length };
}

/** Queued `embed_texts` jobs and how many live sessions offer the current model. */
export async function embedStatus(db: DbOrTx, now: Date): Promise<EmbedStatus> {
  const [queued] = await db
    .select({ n: count() })
    .from(jobs)
    .where(and(eq(jobs.type, "embed_texts"), eq(jobs.status, "queued")));
  const [offering] = await db
    .select({ n: count() })
    .from(workerSessions)
    .innerJoin(workers, eq(workers.id, workerSessions.workerId))
    .where(
      and(
        liveSession(now),
        sql`${workerSessions.capabilities} @> ARRAY[${embedCapability(EMBED_MODEL)}]::text[]`,
      ),
    );
  return { queuedEmbeds: queued?.n ?? 0, offeredBy: offering?.n ?? 0 };
}

/** Queues embeds for every keyword text and non-archived anchor text without a row for the current model; returns the jobs queued. */
async function queueHeldMissing(tx: DbOrTx, now: Date): Promise<number> {
  const model = modelId(EMBED_MODEL);
  const rows = await tx.execute<{ text: string }>(sql`
    SELECT t.text FROM (SELECT ${companyKeywords.text} AS text FROM ${companyKeywords}
      UNION ${liveAnchorTexts}) t
    WHERE NOT EXISTS (SELECT 1 FROM ${textEmbeddings} e WHERE e.model = ${model} AND e.text = t.text)`);
  return queueMissingEmbeds(
    tx,
    rows.map((r) => r.text),
    now,
  );
}

/** Queues embeds for every keyword text and non-archived anchor text without a row for the current model; returns the jobs queued. */
export const queueAllMissingEmbeds = (db: Db, now: Date): Promise<number> =>
  db.transaction((tx) => queueHeldMissing(tx, now));

/** Once a day, deletes the rows of texts no keyword or anchor holds, then queues the held texts without a row (a pass committing a keyword during the delete can lose its row); returns the rows deleted. Locks in order: the day marker FOR UPDATE, the deleted rows in code-point order, then new jobs. */
export async function sweepUnheldEmbeds(
  db: Db,
  now: Date,
  logger: Logger = silentLogger,
): Promise<number> {
  const today = now.toISOString().slice(0, 10);
  return db.transaction(async (tx) => {
    await tx
      .insert(settings)
      .values({ key: LAST_UNHELD_SWEEP_DAY, value: "" })
      .onConflictDoNothing();
    const [marker] = await tx
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, LAST_UNHELD_SWEEP_DAY))
      .for("update");
    if (marker?.value === today) return 0;
    const deleted = await tx.execute<{ text: string }>(sql`
      WITH gone AS (
        SELECT e.model, e.text FROM ${textEmbeddings} e
        WHERE NOT EXISTS (SELECT 1 FROM ${companyKeywords} k WHERE k.text = e.text)
          AND NOT EXISTS (
            SELECT 1 FROM ${industryAnchors} a
            WHERE a.label || ${ANCHOR_TEXT_SEPARATOR} || a.description = e.text)
        ORDER BY e.model COLLATE "C", e.text COLLATE "C"
        FOR UPDATE
      )
      DELETE FROM ${textEmbeddings} d USING gone
      WHERE d.model = gone.model AND d.text = gone.text
      RETURNING d.text`);
    await queueHeldMissing(tx, now);
    await tx.update(settings).set({ value: today }).where(eq(settings.key, LAST_UNHELD_SWEEP_DAY));
    if (deleted.length > 0) logger.info({ deleted: deleted.length }, "unheld embeds deleted");
    return deleted.length;
  });
}
