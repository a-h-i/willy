import {
  FROZEN_SERVICE_FIELDS,
  type FrozenServiceField,
  type Service,
  type ServicePatch,
  type ServiceView,
} from "@willy/shared";
import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { services } from "../db/schema";

type Row = typeof services.$inferSelect;

function toView(row: Row): ServiceView {
  return {
    slug: row.slug,
    name: row.name,
    pitch: row.pitch,
    priceNotes: row.priceNotes,
    targetSignals: row.targetSignals,
    disqualifiers: row.disqualifiers,
    priorityWeight: row.priorityWeight,
    active: row.active,
    rules: row.rules,
    llmThreshold: row.llmThreshold,
    activatedAt: row.activatedAt?.toISOString() ?? null,
  };
}

/** The frozen fields `input` sends with a value other than the stored one; arrays compare in order. */
function frozenChanges(row: Row, input: Partial<Pick<Service, FrozenServiceField>>) {
  return FROZEN_SERVICE_FIELDS.filter(
    (f) => input[f] !== undefined && JSON.stringify(input[f]) !== JSON.stringify(row[f]),
  );
}

/** The stored `field` equals `value`; arrays compare in order. */
function storedEquals(field: FrozenServiceField, value: string | string[]): SQL {
  if (typeof value === "string") return sql`${services[field]} IS NOT DISTINCT FROM ${value}`;
  return sql`to_jsonb(${services[field]}) IS NOT DISTINCT FROM ${JSON.stringify(value)}::jsonb`;
}

/** The row is a draft, or every frozen field `input` sends equals the stored one; undefined when it sends none. */
function frozenUnchanged(input: Partial<Pick<Service, FrozenServiceField>>): SQL | undefined {
  const unchanged = FROZEN_SERVICE_FIELDS.flatMap((f) => {
    const value = input[f];
    return value === undefined ? [] : [storedEquals(f, value)];
  });
  if (unchanged.length === 0) return undefined;
  return sql`(${services.activatedAt} IS NULL OR (${sql.join(unchanged, sql` AND `)}))`;
}

class FrozenImport extends Error {
  constructor(readonly frozen: { slug: string; fields: FrozenServiceField[] }[]) {
    super("import would change frozen fields");
  }
}

/** `activated_at` kept when set, else `now`. */
const activatedNow = (now: Date) =>
  sql`COALESCE(${services.activatedAt}, ${now.toISOString()}::timestamptz)`;

/** `rulesUpdatedAt` moved to `now` when the incoming rules, threshold or active flag differ from the stored ones. */
function rulesUpdatedAt(input: Pick<Service, "rules" | "llmThreshold" | "active">, now: Date): SQL {
  return sql`CASE WHEN ${services.rules} IS DISTINCT FROM ${JSON.stringify(input.rules)}::jsonb
    OR ${services.llmThreshold} <> ${input.llmThreshold}
    OR ${services.active} <> ${input.active}
    THEN ${now.toISOString()}::timestamptz ELSE ${services.rulesUpdatedAt} END`;
}

/** `rulesUpdatedAt` moved to `now` when the incoming active flag differs from the stored one. */
function activeUpdatedAt(active: boolean, now: Date): SQL {
  return sql`CASE WHEN ${services.active} <> ${active}
    THEN ${now.toISOString()}::timestamptz ELSE ${services.rulesUpdatedAt} END`;
}

export class ServiceSlugTakenError extends Error {}

export type ServicePatchOutcome = ServiceView | "not_found" | { frozen: FrozenServiceField[] };
export type ServiceImportOutcome =
  | { created: number; updated: number }
  | { frozen: { slug: string; fields: FrozenServiceField[] }[] };

export async function listServices(db: Db): Promise<ServiceView[]> {
  const rows = await db
    .select()
    .from(services)
    .orderBy(desc(services.priorityWeight), asc(services.name));
  return rows.map(toView);
}

/** Stores a new service as an inactive draft, whatever `active` it is sent. */
export async function createService(db: Db, input: Service): Promise<ServiceView> {
  try {
    const [row] = await db
      .insert(services)
      .values({ ...input, active: false, activatedAt: null })
      .returning();
    return toView(row as Row);
  } catch (err) {
    const cause = err instanceof Error ? (err.cause ?? err) : err;
    if ((cause as { code?: string }).code === "23505") throw new ServiceSlugTakenError(input.slug);
    throw err;
  }
}

/** `rulesUpdatedAt` moved to `now` when a sent rules, threshold or active value differs from the stored one. */
function patchRulesUpdatedAt(patch: ServicePatch, now: Date): SQL {
  const changed = [
    patch.rules !== undefined &&
      sql`${services.rules} IS DISTINCT FROM ${JSON.stringify(patch.rules)}::jsonb`,
    patch.llmThreshold !== undefined && sql`${services.llmThreshold} <> ${patch.llmThreshold}`,
    patch.active !== undefined && sql`${services.active} <> ${patch.active}`,
  ].filter((c): c is SQL => c !== false);
  if (changed.length === 0) return sql`${services.rulesUpdatedAt}`;
  return sql`CASE WHEN ${sql.join(changed, sql` OR `)}
    THEN ${now.toISOString()}::timestamptz ELSE ${services.rulesUpdatedAt} END`;
}

/** Applies the patch in one conditional update: an activated service takes no change to a frozen field, and activation stamps `activatedAt` once. */
export async function patchService(
  db: Db,
  slug: string,
  patch: ServicePatch,
  now: Date,
): Promise<ServicePatchOutcome> {
  const [row] = await db
    .update(services)
    .set({
      ...patch,
      ...(patch.active ? { activatedAt: activatedNow(now) } : {}),
      rulesUpdatedAt: patchRulesUpdatedAt(patch, now),
      updatedAt: now,
    })
    .where(and(eq(services.slug, slug), frozenUnchanged(patch)))
    .returning();
  if (row) return toView(row);
  const [current] = await db.select().from(services).where(eq(services.slug, slug));
  if (!current) return "not_found";
  if (!current.activatedAt) return patchService(db, slug, patch, now);
  return { frozen: frozenChanges(current, patch) };
}

/** Deletes a draft; an activated service is never deleted. */
export async function deleteService(
  db: Db,
  slug: string,
): Promise<"deleted" | "not_found" | "activated"> {
  const rows = await db
    .delete(services)
    .where(and(eq(services.slug, slug), isNull(services.activatedAt)))
    .returning({ id: services.id });
  if (rows.length > 0) return "deleted";
  const [kept] = await db.select({ id: services.id }).from(services).where(eq(services.slug, slug));
  return kept ? "activated" : "not_found";
}

/** Upserts every service by slug in one transaction, or writes nothing when one would change a frozen field of an activated service; a version 1 bundle carries no rules, so existing services keep their rules and threshold. */
export async function importServices(
  db: Db,
  list: Service[],
  bundleVersion: 1 | 2,
  now: Date,
): Promise<ServiceImportOutcome> {
  try {
    return await importInTransaction(db, list, bundleVersion, now);
  } catch (err) {
    if (err instanceof FrozenImport) return { frozen: err.frozen };
    throw err;
  }
}

async function importInTransaction(
  db: Db,
  list: Service[],
  bundleVersion: 1 | 2,
  now: Date,
): Promise<ServiceImportOutcome> {
  return db.transaction(async (tx) => {
    const slugs = list.map((s) => s.slug);
    // NO KEY UPDATE leaves the foreign-key checks of rule results and fits unblocked.
    const existing =
      slugs.length === 0
        ? []
        : await tx
            .select()
            .from(services)
            .where(inArray(services.slug, slugs))
            .orderBy(asc(services.slug))
            .for("no key update");
    const bySlug = new Map(existing.map((row) => [row.slug, row]));
    const frozen = list.flatMap((input) => {
      const row = bySlug.get(input.slug);
      const fields = row?.activatedAt ? frozenChanges(row, input) : [];
      return fields.length > 0 ? [{ slug: input.slug, fields }] : [];
    });
    if (frozen.length > 0) return { frozen };

    let created = 0;
    let updated = 0;
    const bySlugOrder = [...list].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    for (const input of bySlugOrder) {
      // Leaving the key column slug out of the update keeps foreign-key checks on services unblocked.
      const { slug: _, ...fields } = input;
      const activatedAt = input.active ? activatedNow(now) : sql`${services.activatedAt}`;
      const set =
        bundleVersion === 1
          ? {
              ...fields,
              rules: sql`${services.rules}`,
              llmThreshold: sql`${services.llmThreshold}`,
              rulesUpdatedAt: activeUpdatedAt(input.active, now),
              activatedAt,
              updatedAt: now,
            }
          : { ...fields, rulesUpdatedAt: rulesUpdatedAt(input, now), activatedAt, updatedAt: now };
      const [row] = await tx
        .insert(services)
        .values({ ...input, activatedAt: input.active ? now : null })
        .onConflictDoUpdate({ target: services.slug, set, setWhere: frozenUnchanged(input) })
        .returning({ inserted: sql<boolean>`(xmax = 0)` });
      if (!row) {
        const [current] = await tx.select().from(services).where(eq(services.slug, input.slug));
        const fields = current ? frozenChanges(current, input) : [];
        throw new FrozenImport([{ slug: input.slug, fields }]);
      }
      if (row.inserted) created++;
      else updated++;
    }
    return { created, updated };
  });
}
