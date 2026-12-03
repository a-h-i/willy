import {
  ANCHOR_TEXT_SEPARATOR,
  EMBED_MODEL,
  type FitIndustry,
  type KeywordOrigin,
  type LeadIndustry,
  modelId,
} from "@willy/shared";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { companyIndustries, industryAnchors } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";

/** The companies' stored tags of non-archived anchors, best score first, ties by key; no scores are recomputed. */
export async function storedIndustries(
  db: DbOrTx,
  companyIds: string[],
): Promise<Map<string, (FitIndustry & { anchorId: string })[]>> {
  const byCompany = new Map<string, (FitIndustry & { anchorId: string })[]>();
  if (companyIds.length === 0) return byCompany;
  const rows = await db
    .select({
      companyId: companyIndustries.companyId,
      anchorId: industryAnchors.id,
      key: industryAnchors.key,
      label: industryAnchors.label,
      score: companyIndustries.score,
    })
    .from(companyIndustries)
    .innerJoin(industryAnchors, eq(industryAnchors.id, companyIndustries.anchorId))
    .where(and(anyId(companyIndustries.companyId, companyIds), isNull(industryAnchors.archivedAt)))
    .orderBy(desc(companyIndustries.score), sql`${industryAnchors.key} COLLATE "C"`);
  for (const { companyId, ...tag } of rows) {
    byCompany.set(companyId, [...(byCompany.get(companyId) ?? []), tag]);
  }
  return byCompany;
}

/** The company's tags with, for each, the company keyword closest to its anchor and that keyword's origin. */
export async function leadIndustries(db: DbOrTx, companyId: string): Promise<LeadIndustry[]> {
  const tags = (await storedIndustries(db, [companyId])).get(companyId) ?? [];
  if (tags.length === 0) return [];
  const model = modelId(EMBED_MODEL);
  const best = await db.execute<{ anchor_id: string; text: string; origin: KeywordOrigin }>(sql`
    SELECT DISTINCT ON (a.id) a.id AS anchor_id, k.text, k.origin
    FROM industry_anchors a
    JOIN text_embeddings ae
      ON ae.model = ${model} AND ae.text = a.label || ${ANCHOR_TEXT_SEPARATOR} || a.description
         AND ae.embedding IS NOT NULL
    JOIN company_keywords k ON k.company_id = ${companyId}
    JOIN text_embeddings ke ON ke.model = ${model} AND ke.text = k.text AND ke.embedding IS NOT NULL
    WHERE a.id IN (${sql.join(
      tags.map((t) => sql`${t.anchorId}`),
      sql`, `,
    )})
    ORDER BY a.id, k.weight * (1 - (ke.embedding <=> ae.embedding)) DESC, k.text COLLATE "C", k.origin`);
  const keywordOf = new Map(best.map((r) => [r.anchor_id, r]));
  return tags.map(({ anchorId, ...tag }) => ({
    ...tag,
    keyword: keywordOf.get(anchorId)?.text ?? null,
    origin: keywordOf.get(anchorId)?.origin ?? null,
  }));
}
