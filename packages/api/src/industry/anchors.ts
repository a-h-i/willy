import {
  type AnchorInput,
  AnchorInputSchema,
  anchorText,
  type IndustryAnchorView,
} from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companyIndustries, industryAnchors } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { queueMissingEmbeds } from "./embeds";
import { rematchAll } from "./match";

export type AnchorCreate = { anchor: IndustryAnchorView } | { error: "key_taken" };

const MAX_KEY = 60;

const pgCode = (err: unknown) =>
  ((err instanceof Error ? (err.cause ?? err) : err) as { code?: string }).code;

/** The label as lower-case ASCII letters and digits joined by single dashes. */
function slugOf(label: string): string {
  return label
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The slug cut so that `suffix` fits in 60 characters, then the suffix. */
const withSuffix = (slug: string, suffix: string) =>
  slug.slice(0, MAX_KEY - suffix.length).replace(/-+$/, "") + suffix;

/** A free key for the label: its slug, else `industry-<n>` with the lowest free n ≥ 1; a taken slug gets the lowest free `-2`, `-3`, …. */
export async function anchorKey(tx: DbOrTx, label: string): Promise<string> {
  const rows = await tx.select({ key: industryAnchors.key }).from(industryAnchors);
  const taken = new Set(rows.map((r) => r.key));
  const slug = slugOf(label);
  if (slug === "") {
    let n = 1;
    while (taken.has(`industry-${n}`)) n++;
    return `industry-${n}`;
  }
  if (!taken.has(withSuffix(slug, ""))) return withSuffix(slug, "");
  let n = 2;
  while (taken.has(withSuffix(slug, `-${n}`))) n++;
  return withSuffix(slug, `-${n}`);
}

/** The anchors matching `where` with their tagged company counts, live ones first, each group by label. */
async function views(tx: DbOrTx, where?: SQL): Promise<IndustryAnchorView[]> {
  const a = industryAnchors;
  const rows = await tx
    .select({
      id: a.id,
      key: a.key,
      label: a.label,
      description: a.description,
      archivedAt: a.archivedAt,
      companies: sql<number>`(SELECT count(*)::int FROM ${companyIndustries}
        WHERE ${companyIndustries.anchorId} = ${a.id})`,
    })
    .from(a)
    .where(where)
    .orderBy(sql`${a.archivedAt} IS NOT NULL`, asc(a.label), asc(a.key));
  return rows.map((r) => ({ ...r, archivedAt: r.archivedAt?.toISOString() ?? null }));
}

const viewOf = async (tx: DbOrTx, id: string) =>
  (await views(tx, eq(industryAnchors.id, id)))[0] ?? null;

/** Every anchor, archived ones included. */
export const listAnchors = (db: DbOrTx) => views(db);

/** Creates an anchor under a fresh key and queues its text's embed; a key taken by a concurrent create is tried once more. */
export async function createAnchor(db: Db, input: AnchorInput, now: Date): Promise<AnchorCreate> {
  const fields = AnchorInputSchema.parse(input);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const anchor = await db.transaction(async (tx) => {
        const key = await anchorKey(tx, fields.label);
        const [row] = await tx
          .insert(industryAnchors)
          .values({ key, ...fields, createdAt: now, updatedAt: now })
          .returning({ id: industryAnchors.id });
        if (!row) throw new Error("anchor insert returned no row");
        await queueMissingEmbeds(tx, [anchorText(fields)], now);
        return viewOf(tx, row.id);
      });
      if (!anchor) throw new Error("created anchor not found");
      touch(db, { kind: "settings" });
      return { anchor };
    } catch (err) {
      if (pgCode(err) !== "23505") throw err;
    }
  }
  return { error: "key_taken" };
}

/** Sets the anchor's label and description, keeping its key, and queues its text's embed; null when there is no such anchor. */
export async function updateAnchor(
  db: Db,
  id: string,
  input: AnchorInput,
  now: Date,
): Promise<IndustryAnchorView | null> {
  const fields = AnchorInputSchema.parse(input);
  const anchor = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(industryAnchors)
      .set({ ...fields, updatedAt: now })
      .where(eq(industryAnchors.id, id))
      .returning({ id: industryAnchors.id });
    if (!row) return null;
    await queueMissingEmbeds(tx, [anchorText(fields)], now);
    return viewOf(tx, id);
  });
  if (anchor) touch(db, { kind: "settings" });
  return anchor;
}

/** Sets or clears the anchor's archive time and, when that changed it, re-matches every company in the same transaction. Locks in order: the anchor row, embed jobs, the marks in domain order. */
async function setArchived(
  db: Db,
  id: string,
  archived: boolean,
  now: Date,
  logger: Logger,
): Promise<IndustryAnchorView | null> {
  const anchor = await db.transaction(async (tx: Tx) => {
    const [row] = await tx
      .update(industryAnchors)
      .set({ archivedAt: archived ? now : null, updatedAt: now })
      .where(
        and(
          eq(industryAnchors.id, id),
          archived ? isNull(industryAnchors.archivedAt) : isNotNull(industryAnchors.archivedAt),
        ),
      )
      .returning({ label: industryAnchors.label, description: industryAnchors.description });
    if (row) {
      if (!archived) await queueMissingEmbeds(tx, [anchorText(row)], now);
      await rematchAll(tx, now, logger);
    }
    return viewOf(tx, id);
  });
  if (anchor) touch(db, { kind: "settings" });
  return anchor;
}

/** Archives the anchor, so it tags no company, and re-matches at once; null when there is no such anchor. */
export const archiveAnchor = (db: Db, id: string, now: Date, logger: Logger = silentLogger) =>
  setArchived(db, id, true, now, logger);

/** Brings an archived anchor back, queueing its text's embed when missing, and re-matches at once; null when there is no such anchor. */
export const unarchiveAnchor = (db: Db, id: string, now: Date, logger: Logger = silentLogger) =>
  setArchived(db, id, false, now, logger);
