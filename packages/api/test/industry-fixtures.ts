import { anchorText, EMBED_MODEL, type KeywordOrigin, keywordText, modelId } from "@willy/shared";
import type { Db } from "../src/db/client";
import {
  companyIndustries,
  companyKeywords,
  industryAnchors,
  textEmbeddings,
} from "../src/db/schema";

const DIMS = 256;
const MODEL = modelId(EMBED_MODEL);

/** A unit vector along axis `i`. */
export const axis = (i: number) => Array.from({ length: DIMS }, (_, j) => (j === i ? 1 : 0));

/** A unit vector whose cosine with `axis(0)` is `c`. */
export const near = (c: number) =>
  Array.from({ length: DIMS }, (_, k) => (k === 0 ? c : k === DIMS - 1 ? Math.sqrt(1 - c * c) : 0));

export interface TagKeyword {
  text: string;
  origin: KeywordOrigin;
  weight: number;
  vector: number[];
}

/** Stores an anchor with its vector and tags the company with it at `score`, keeping the given keywords. */
export async function tagCompany(
  db: Db,
  companyId: string,
  anchor: { label: string; vector?: number[] },
  score: number,
  keywords: TagKeyword[] = [],
) {
  const description = `${anchor.label} companies`;
  const key = anchor.label.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const now = new Date("2026-12-03T10:00:00Z");
  const [row] = await db
    .insert(industryAnchors)
    .values({ key, label: anchor.label, description, createdAt: now, updatedAt: now })
    .returning({ id: industryAnchors.id });
  if (!row) throw new Error("anchor not created");
  await db
    .insert(textEmbeddings)
    .values({
      model: MODEL,
      text: anchorText({ label: anchor.label, description }),
      embedding: anchor.vector ?? axis(0),
    })
    .onConflictDoNothing();
  await db.insert(companyIndustries).values({ companyId, anchorId: row.id, score });
  for (const k of keywords) {
    const text = keywordText(k.text) as string;
    await db
      .insert(companyKeywords)
      .values({ companyId, text, origin: k.origin, weight: k.weight })
      .onConflictDoNothing();
    await db
      .insert(textEmbeddings)
      .values({ model: MODEL, text, embedding: k.vector })
      .onConflictDoNothing();
  }
  return row.id;
}
