import {
  type AnchorInput,
  AnchorInputSchema,
  type AnchorInUse,
  anchorText,
  type IndustryAnchorView,
} from "@willy/shared";
import { industryKeysOf } from "@willy/shared/cel";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companyIndustries, industryAnchors, services } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { hasEmbedRow, queueMissingEmbeds } from "./embeds";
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

/** Queues the anchor text's embed when it has no row, else re-matches every company at once, as its landing would. */
async function embedOrRematch(tx: Tx, text: string, now: Date, logger: Logger): Promise<void> {
  if (await hasEmbedRow(tx, text)) await rematchAll(tx, now, logger);
  else await queueMissingEmbeds(tx, [text], now);
}

/** Creates an anchor under a fresh key and queues its text's embed or re-matches; a key taken by a concurrent create is tried once more. */
export async function createAnchor(
  db: Db,
  input: AnchorInput,
  now: Date,
  logger: Logger = silentLogger,
): Promise<AnchorCreate> {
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
        await embedOrRematch(tx, anchorText(fields), now, logger);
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

/** Sets the anchor's label and description, keeping its key; a changed text queues its embed, or re-matches when the anchor is live and the text has a row; null when there is no such anchor. Locks the anchor row FOR UPDATE, then the marks in domain order. */
export async function updateAnchor(
  db: Db,
  id: string,
  input: AnchorInput,
  now: Date,
  logger: Logger = silentLogger,
): Promise<IndustryAnchorView | null> {
  const fields = AnchorInputSchema.parse(input);
  const anchor = await db.transaction(async (tx) => {
    const [old] = await tx
      .select({
        label: industryAnchors.label,
        description: industryAnchors.description,
        archivedAt: industryAnchors.archivedAt,
      })
      .from(industryAnchors)
      .where(eq(industryAnchors.id, id))
      .for("update");
    if (!old) return null;
    await tx
      .update(industryAnchors)
      .set({ ...fields, updatedAt: now })
      .where(eq(industryAnchors.id, id));
    const text = anchorText(fields);
    if (text === anchorText(old)) return viewOf(tx, id);
    if (old.archivedAt) await queueMissingEmbeds(tx, [text], now);
    else await embedOrRematch(tx, text, now, logger);
    return viewOf(tx, id);
  });
  if (anchor) touch(db, { kind: "settings" });
  return anchor;
}

/** The live keys among `keys`, locking their anchor rows FOR SHARE in id order, the pass's order, so an archive either commits before and is seen or waits until the caller commits. */
export async function lockLiveKeys(tx: Tx, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await tx
    .select({ key: industryAnchors.key, archivedAt: industryAnchors.archivedAt })
    .from(industryAnchors)
    .where(inArray(industryAnchors.key, keys))
    .orderBy(asc(industryAnchors.id))
    .for("share");
  return new Set(rows.filter((r) => r.archivedAt === null).map((r) => r.key));
}

/** The keys among `keys` that name a live anchor, without locking. */
export async function liveKeys(db: DbOrTx, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await db
    .select({ key: industryAnchors.key })
    .from(industryAnchors)
    .where(and(inArray(industryAnchors.key, keys), isNull(industryAnchors.archivedAt)));
  return new Set(rows.map((r) => r.key));
}

/** Every service rule, active service or not, that names `key`, by service name. */
async function rulesNaming(tx: Tx, key: string): Promise<AnchorInUse["rules"]> {
  const rows = await tx
    .select({ name: services.name, rules: services.rules })
    .from(services)
    .orderBy(asc(services.name), asc(services.slug));
  return rows.flatMap((s) =>
    s.rules.flatMap((rule) =>
      rule.kind === "fact" && industryKeysOf(rule.expr).includes(key)
        ? [{ service: s.name, rule: rule.label }]
        : [],
    ),
  );
}

/** Sets or clears the anchor's archive time and, when that changed it, re-matches every company in the caller's transaction. Locks after the anchor row: embed jobs, then the marks in domain order. */
async function writeArchived(
  tx: Tx,
  id: string,
  archived: boolean,
  now: Date,
  logger: Logger,
): Promise<IndustryAnchorView | null> {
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
}

/** Archives the anchor, so it tags no company, and re-matches at once; refused while any service's rule names it; null when there is no such anchor. The anchor row is locked FOR UPDATE before the rules are read, so a rule save naming it either committed first and is seen, or waits and then finds it archived. */
export async function archiveAnchor(
  db: Db,
  id: string,
  now: Date,
  logger: Logger = silentLogger,
): Promise<IndustryAnchorView | AnchorInUse | null> {
  const out = await db.transaction(async (tx: Tx) => {
    const [locked] = await tx
      .select({ key: industryAnchors.key, archivedAt: industryAnchors.archivedAt })
      .from(industryAnchors)
      .where(eq(industryAnchors.id, id))
      .for("update");
    if (!locked) return null;
    const rules = locked.archivedAt === null ? await rulesNaming(tx, locked.key) : [];
    if (rules.length > 0) return { error: "anchor_in_use" as const, rules };
    return writeArchived(tx, id, true, now, logger);
  });
  if (out && !("error" in out)) touch(db, { kind: "settings" });
  return out;
}

/** Brings an archived anchor back, queueing its text's embed when missing, and re-matches at once; null when there is no such anchor. */
export async function unarchiveAnchor(
  db: Db,
  id: string,
  now: Date,
  logger: Logger = silentLogger,
): Promise<IndustryAnchorView | null> {
  const anchor = await db.transaction((tx: Tx) => writeArchived(tx, id, false, now, logger));
  if (anchor) touch(db, { kind: "settings" });
  return anchor;
}
