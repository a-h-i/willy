import {
  ANCHOR_TEXT_SEPARATOR,
  EMBED_MODEL,
  INDUSTRY_THRESHOLD,
  MAX_INDUSTRIES,
  modelId,
} from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { asc, eq, type SQL, sql } from "drizzle-orm";
import { companyIndustries, companyKeywords, industryAnchors, textEmbeddings } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { requestReevaluations } from "../reevaluation/mark";

/** One industry tag a company's keywords earn. */
export interface IndustryMatch {
  anchorId: string;
  key: string;
  score: number;
}

interface MatchRow extends Record<string, unknown> {
  company_id: string;
  anchor_id: string;
  key: string;
  score: number;
}

/** The embedded text of the anchor aliased `a`, as `anchorText` builds it. */
const anchorTextOf = sql`a.label || ${ANCHOR_TEXT_SEPARATOR} || a.description`;

/** Each company's top three non-archived anchors by the best weighted cosine similarity of any keyword, at or above the threshold, ties by key; failed vectors score nothing. */
export function industryMatchSql(scope: { companyId: string } | "all"): SQL {
  const model = modelId(EMBED_MODEL);
  const only = scope === "all" ? sql`` : sql`AND k.company_id = ${scope.companyId}`;
  return sql`
    SELECT r.company_id, r.anchor_id, r.key, r.score FROM (
      SELECT s.company_id, s.anchor_id, s.key, s.score,
        row_number() OVER (PARTITION BY s.company_id ORDER BY s.score DESC, s.key COLLATE "C") AS rank
      FROM (
        SELECT k.company_id, a.id AS anchor_id, a.key,
          max(k.weight * (1 - (ke.embedding <=> ae.embedding))) AS score
        FROM ${companyKeywords} k
        JOIN ${textEmbeddings} ke
          ON ke.model = ${model} AND ke.text = k.text AND ke.embedding IS NOT NULL
        CROSS JOIN ${industryAnchors} a
        JOIN ${textEmbeddings} ae
          ON ae.model = ${model} AND ae.text = ${anchorTextOf} AND ae.embedding IS NOT NULL
        WHERE a.archived_at IS NULL ${only}
        GROUP BY k.company_id, a.id, a.key
      ) s
      WHERE s.score >= ${INDUSTRY_THRESHOLD} AND s.score <> 'NaN'::float8
    ) r
    WHERE r.rank <= ${MAX_INDUSTRIES}
    ORDER BY r.company_id, r.rank`;
}

/** The company's industry matches, best first; "pending" while one of its keyword texts or a non-archived anchor's text has no row for the current model. */
export async function matchIndustries(
  tx: DbOrTx,
  companyId: string,
): Promise<"pending" | IndustryMatch[]> {
  const model = modelId(EMBED_MODEL);
  const [state] = await tx.execute<{ pending: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${companyKeywords} k
      WHERE k.company_id = ${companyId} AND NOT EXISTS (
        SELECT 1 FROM ${textEmbeddings} e WHERE e.model = ${model} AND e.text = k.text)
    ) OR EXISTS (
      SELECT 1 FROM ${industryAnchors} a
      WHERE a.archived_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM ${textEmbeddings} e WHERE e.model = ${model} AND e.text = ${anchorTextOf})
    ) AS pending`);
  if (state?.pending) return "pending";
  const rows = await tx.execute<MatchRow>(industryMatchSql({ companyId }));
  return rows.map((r) => ({ anchorId: r.anchor_id, key: r.key, score: Number(r.score) }));
}

const fourPlaces = (score: number) => Math.round(score * 10_000);

/** Rewrites the company's industry tags when their set or a score to 4 places changed, leaving them while matching is pending; true when it rewrote them. Locks in order: the company (caller), every anchor row FOR SHARE in id order, so an anchor write compares against tags written before it or is matched after it, then the company's tag rows. */
export async function industryStep(tx: Tx, companyId: string, _now: Date): Promise<boolean> {
  await tx
    .select({ id: industryAnchors.id })
    .from(industryAnchors)
    .orderBy(asc(industryAnchors.id))
    .for("share");
  const matches = await matchIndustries(tx, companyId);
  if (matches === "pending") return false;
  const stored = await tx
    .select({ anchorId: companyIndustries.anchorId, score: companyIndustries.score })
    .from(companyIndustries)
    .where(eq(companyIndustries.companyId, companyId));
  const storedScores = new Map(stored.map((s) => [s.anchorId, fourPlaces(s.score)]));
  const changed =
    matches.length !== stored.length ||
    matches.some((m) => storedScores.get(m.anchorId) !== fourPlaces(m.score));
  if (!changed) return false;
  await tx.delete(companyIndustries).where(eq(companyIndustries.companyId, companyId));
  if (matches.length > 0) {
    const rows = [...matches]
      .sort((a, b) => (a.anchorId < b.anchorId ? -1 : 1))
      .map((m) => ({ companyId, anchorId: m.anchorId, score: m.score }));
    await tx.insert(companyIndustries).values(rows);
  }
  return true;
}

/** The sorted ids of companies whose current matches differ from their stored tags in set or order. */
async function industryMatchChanged(tx: Tx): Promise<string[]> {
  const rows = await tx.execute<{ company_id: string }>(sql`
    WITH current AS (
      SELECT m.company_id, array_agg(m.anchor_id ORDER BY m.score DESC, m.key COLLATE "C") AS anchors
      FROM (${industryMatchSql("all")}) m
      GROUP BY m.company_id
    ), stored AS (
      SELECT ci.company_id,
        array_agg(ci.anchor_id ORDER BY ci.score DESC, a.key COLLATE "C") AS anchors
      FROM ${companyIndustries} ci JOIN ${industryAnchors} a ON a.id = ci.anchor_id
      GROUP BY ci.company_id
    )
    SELECT coalesce(c.company_id, s.company_id) AS company_id
    FROM current c FULL JOIN stored s ON s.company_id = c.company_id
    WHERE c.anchors IS DISTINCT FROM s.anchors
    ORDER BY 1`);
  return rows.map((r) => r.company_id);
}

/** Marks every company whose matches no longer equal its stored tags for a pass with fits held (mark rows in domain order), and refreshes the settings' tag counts; returns how many it marked. */
export async function rematchAll(
  tx: Tx,
  now: Date,
  logger: Logger = silentLogger,
): Promise<number> {
  const ids = await industryMatchChanged(tx);
  await requestReevaluations(tx, ids, now, { holdFits: true });
  touch(tx, { kind: "settings" });
  logger.info({ marked: ids.length }, "industry re-match");
  return ids.length;
}

/** Whether any of the texts is the embedded text of a non-archived anchor. */
export async function anyAnchorText(tx: DbOrTx, texts: string[]): Promise<boolean> {
  if (texts.length === 0) return false;
  const [row] = await tx.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${industryAnchors} a
      WHERE a.archived_at IS NULL
        AND ${anchorTextOf} IN (SELECT jsonb_array_elements_text(${JSON.stringify(texts)}::jsonb))
    ) AS found`);
  return row?.found ?? false;
}
