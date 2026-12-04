import { POSTS_NODES } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { lockCompany } from "../companies/lock";
import type { Db } from "../db/client";
import { companies, companyPages, fits, flowResults, jobs, signals } from "../db/schema";
import { countMerge } from "../flows/merge";
import { type IssueRecorder, noIssues, recordSweepFailure } from "../issues/record";
import type { Tx } from "../jobs/queue";
import { requestReevaluation } from "../reevaluation/mark";
import { getLeadSettings } from "../settings/repo";

/** Companies whose old posts one tick deletes at most. */
export const POSTS_SWEEP_COMPANIES = 100;

/** Step jobs whose payload and result one tick blanks at most. */
const JOBS_SWEEP_LIMIT = 1000;

/** Inlined so the planner can match the partial index `jobs_step_retention_idx`. */
const stepJobTypes = sql.raw(
  "'feed_fetch', 'hn_search', 'web_search', 'llm_extract', 'research', 'traits'",
);

const postsNodes = sql.join(
  POSTS_NODES.map((n) => sql`${n}`),
  sql`, `,
);

/** An ISO text as timestamptz, null when Postgres cannot hold it. */
const asTime = (text: SQL) =>
  sql`(CASE WHEN ${text} ~ '^[0-9]{4}-' AND left(${text}, 4) <> '0000' THEN (${text})::timestamptz END)`;

/** True for a `post` signal published, or else observed, before the cutoff. */
const oldSignal = (cutoff: SQL) =>
  sql`${signals.step} = 'posts' AND ${signals.type} = 'post'
    AND coalesce(${asTime(sql`${signals.value}->>'publishedAt'`)}, ${signals.observedAt}) < ${cutoff}`;

/** The items array of a posts node row, empty when it holds none. */
const itemsOf = sql`(CASE WHEN jsonb_typeof(${flowResults.data}->'items') = 'array'
  THEN ${flowResults.data}->'items' ELSE '[]'::jsonb END)`;

/** True for a posts item published, or else landed, before the cutoff. */
const oldItem = (item: SQL, cutoff: SQL) =>
  sql`coalesce(${asTime(sql`${item}->>'publishedAt'`)}, ${flowResults.landedAt}) < ${cutoff}`;

/** True for a fit's post citation snapshot published, or else observed, before the cutoff. */
const oldSnapshot = (snap: SQL, cutoff: SQL) =>
  sql`coalesce(${snap}->>'type' = 'post' AND coalesce(
    ${asTime(sql`${snap}->'value'->>'publishedAt'`)}, ${asTime(sql`${snap}->>'observedAt'`)}) < ${cutoff}, false)`;

/** True for a posts search page published, or else fetched, before the cutoff. */
const oldPage = (cutoff: SQL) =>
  sql`${companyPages.purpose} = 'posts'
    AND coalesce(${companyPages.publishedAt}, ${companyPages.fetchedAt}) < ${cutoff}`;

/** Deletes the posts older than the retention period of companies holding any, at most `limit` companies a tick in domain order, one transaction each; then blanks old finished step jobs' payload and result. Returns the post signals deleted. */
export async function sweepPosts(
  db: Db,
  now: Date,
  limit = POSTS_SWEEP_COMPANIES,
  issues: IssueRecorder = noIssues,
  logger: Logger = silentLogger,
): Promise<number> {
  const { postRetentionDays } = await getLeadSettings(db);
  const cutoff = sql`${new Date(now.getTime() - postRetentionDays * 86_400_000).toISOString()}::timestamptz`;
  const due = await db
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(
      sql`EXISTS (SELECT 1 FROM ${signals}
          WHERE ${signals.companyId} = ${companies.id} AND ${oldSignal(cutoff)})
        OR EXISTS (SELECT 1 FROM ${flowResults}, jsonb_array_elements(${itemsOf}) AS i(item)
          WHERE ${flowResults.companyId} = ${companies.id} AND ${flowResults.node} IN (${postsNodes})
            AND ${oldItem(sql`i.item`, cutoff)})
        OR EXISTS (SELECT 1 FROM ${companyPages}
          WHERE ${companyPages.companyId} = ${companies.id} AND ${oldPage(cutoff)})
        OR EXISTS (SELECT 1 FROM ${fits}, jsonb_array_elements(${fits.citations}) AS c(snap)
          WHERE ${fits.companyId} = ${companies.id} AND ${oldSnapshot(sql`c.snap`, cutoff)})`,
    )
    .orderBy(asc(companies.domain))
    .limit(limit);
  let deleted = 0;
  for (const company of due) {
    try {
      deleted += await db.transaction((tx) => sweepCompany(tx, company.id, cutoff, now, logger));
    } catch (err) {
      await recordSweepFailure(issues, "sweep:posts", company.domain, err);
    }
  }
  await db.execute(sql`
    UPDATE ${jobs} SET payload = '{}'::jsonb, result = NULL
    WHERE ${jobs.id} IN (
      SELECT ${jobs.id} FROM ${jobs}
      WHERE ${jobs.status} IN ('done', 'failed')
        AND ${jobs.type} IN (${stepJobTypes})
        AND ${jobs.updatedAt} < ${cutoff}
        AND ${jobs.payload} <> '{}'::jsonb
      ORDER BY ${jobs.updatedAt}
      LIMIT ${JOBS_SWEEP_LIMIT}
      FOR UPDATE SKIP LOCKED)`);
  return deleted;
}

/** Deletes one company's old posts under its row lock, counting a changed merge and marking it for re-evaluation when a post signal went; returns the post signals deleted. */
async function sweepCompany(
  tx: Tx,
  companyId: string,
  cutoff: SQL,
  now: Date,
  logger: Logger,
): Promise<number> {
  if (!(await lockCompany(tx, companyId))) return 0;
  const [gone] = await tx.execute<{ n: number }>(sql`
    WITH gone AS (
      DELETE FROM ${signals}
      WHERE ${signals.companyId} = ${companyId} AND ${oldSignal(cutoff)}
      RETURNING ${signals.key} AS key
    ), seen AS (
      DELETE FROM signal_first_seen s USING gone
      WHERE s.company_id = ${companyId} AND s.key = gone.key
    ), flags AS (
      DELETE FROM signal_flags f USING gone
      WHERE f.company_id = ${companyId} AND f.signal_key = gone.key
    ), cited AS (
      UPDATE fits SET citations = (
        SELECT coalesce(jsonb_agg(c.snap ORDER BY c.ord), '[]'::jsonb)
        FROM jsonb_array_elements(fits.citations) WITH ORDINALITY AS c(snap, ord)
        WHERE NOT (EXISTS (SELECT 1 FROM gone WHERE gone.key = c.snap->>'key')
          OR ${oldSnapshot(sql`c.snap`, cutoff)}))
      WHERE fits.company_id = ${companyId} AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(fits.citations) AS c(snap)
        WHERE EXISTS (SELECT 1 FROM gone WHERE gone.key = c.snap->>'key')
          OR ${oldSnapshot(sql`c.snap`, cutoff)})
    )
    SELECT count(*)::int AS n FROM gone`);
  // Pages before flow_results, the order a search landing takes them in.
  const oldPages = await tx
    .select({ url: companyPages.url })
    .from(companyPages)
    .where(sql`${companyPages.companyId} = ${companyId} AND ${oldPage(cutoff)}`)
    .orderBy(asc(companyPages.url))
    .for("update");
  if (oldPages.length > 0) {
    await tx.delete(companyPages).where(
      and(
        eq(companyPages.companyId, companyId),
        inArray(
          companyPages.url,
          oldPages.map((p) => p.url),
        ),
      ),
    );
  }
  const inCompanyPosts = sql`${flowResults.companyId} = ${companyId} AND ${flowResults.node} IN (${postsNodes})`;
  await tx.execute(sql`
    DELETE FROM ${flowResults}
    WHERE ${inCompanyPosts}
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(${itemsOf}) AS i(item)
        WHERE ${oldItem(sql`i.item`, cutoff)})
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${itemsOf}) AS i(item)
        WHERE NOT ${oldItem(sql`i.item`, cutoff)})`);
  await tx.execute(sql`
    UPDATE ${flowResults} SET data = jsonb_set(${flowResults.data}, '{items}', (
      SELECT coalesce(jsonb_agg(i.item ORDER BY i.ord), '[]'::jsonb)
      FROM jsonb_array_elements(${itemsOf}) WITH ORDINALITY AS i(item, ord)
      WHERE NOT ${oldItem(sql`i.item`, cutoff)}))
    WHERE ${inCompanyPosts}
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(${itemsOf}) AS i(item)
        WHERE ${oldItem(sql`i.item`, cutoff)})`);
  const n = gone?.n ?? 0;
  if (n > 0) {
    await countMerge(tx, companyId);
    await requestReevaluation(tx, companyId, now, { logger });
  }
  return n;
}

/** Companies whose old tenders one tick deletes at most. */
export const TENDER_SWEEP_COMPANIES = 100;

/** True for a `tender` signal observed more than 24 months before `now`. */
const oldTender = (now: Date) =>
  sql`${signals.step} = 'tenders' AND ${signals.type} = 'tender'
    AND ${signals.observedAt} < ${now.toISOString()}::timestamptz - interval '24 months'`;

/** Deletes the tenders observed more than 24 months ago of companies holding any, at most `limit` companies a tick in domain order, one transaction each. Returns the tender signals deleted. */
export async function sweepTenders(
  db: Db,
  now: Date,
  limit = TENDER_SWEEP_COMPANIES,
  issues: IssueRecorder = noIssues,
  logger: Logger = silentLogger,
): Promise<number> {
  const due = await db
    .select({ id: companies.id, domain: companies.domain })
    .from(companies)
    .where(
      sql`EXISTS (SELECT 1 FROM ${signals}
        WHERE ${signals.companyId} = ${companies.id} AND ${oldTender(now)})`,
    )
    .orderBy(asc(companies.domain))
    .limit(limit);
  let deleted = 0;
  for (const company of due) {
    try {
      deleted += await db.transaction((tx) => sweepCompanyTenders(tx, company.id, now, logger));
    } catch (err) {
      await recordSweepFailure(issues, "sweep:tenders", company.domain, err);
    }
  }
  return deleted;
}

/** Deletes one company's old tenders in key order with the first-seen rows and flags of keys it no longer holds, counting a changed merge and marking it when any went; its company lock comes first, and every writer of the rows it deletes takes that lock first. */
async function sweepCompanyTenders(
  tx: Tx,
  companyId: string,
  now: Date,
  logger: Logger,
): Promise<number> {
  if (!(await lockCompany(tx, companyId))) return 0;
  const [gone] = await tx.execute<{ n: number }>(sql`
    WITH old AS (
      SELECT ${signals.id} AS id FROM ${signals}
      WHERE ${signals.companyId} = ${companyId} AND ${oldTender(now)}
      ORDER BY ${signals.key}
      FOR UPDATE
    ), gone AS (
      DELETE FROM ${signals} USING old
      WHERE ${signals.id} = old.id
      RETURNING ${signals.key} AS key
    ), lost AS (
      SELECT DISTINCT gone.key FROM gone
      WHERE NOT EXISTS (SELECT 1 FROM ${signals} s
        WHERE s.company_id = ${companyId} AND s.key = gone.key AND s.id NOT IN (SELECT id FROM old))
    ), seen AS (
      DELETE FROM signal_first_seen s USING lost
      WHERE s.company_id = ${companyId} AND s.key = lost.key
    ), flags AS (
      DELETE FROM signal_flags f USING lost
      WHERE f.company_id = ${companyId} AND f.signal_key = lost.key
    )
    SELECT count(*)::int AS n FROM gone`);
  const n = gone?.n ?? 0;
  if (n > 0) {
    await countMerge(tx, companyId);
    await requestReevaluation(tx, companyId, now, { merge: true, logger });
  }
  return n;
}
