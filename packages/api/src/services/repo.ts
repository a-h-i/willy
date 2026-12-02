import type { Service, ServicePatch } from "@willy/shared";
import { asc, desc, eq, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { services } from "../db/schema";

type Row = typeof services.$inferSelect;

function toService(row: Row): Service {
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
  };
}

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

export async function listServices(db: Db): Promise<Service[]> {
  const rows = await db
    .select()
    .from(services)
    .orderBy(desc(services.priorityWeight), asc(services.name));
  return rows.map(toService);
}

export async function createService(db: Db, input: Service): Promise<Service> {
  try {
    const [row] = await db.insert(services).values(input).returning();
    return toService(row as Row);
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

export async function patchService(
  db: Db,
  slug: string,
  patch: ServicePatch,
): Promise<Service | null> {
  const now = new Date();
  const [row] = await db
    .update(services)
    .set({ ...patch, rulesUpdatedAt: patchRulesUpdatedAt(patch, now), updatedAt: now })
    .where(eq(services.slug, slug))
    .returning();
  return row ? toService(row) : null;
}

export async function deleteService(db: Db, slug: string): Promise<boolean> {
  const rows = await db
    .delete(services)
    .where(eq(services.slug, slug))
    .returning({ id: services.id });
  return rows.length > 0;
}

/** Upserts every service by slug in one transaction; a version 1 bundle carries no rules, so existing services keep their rules and threshold. */
export async function importServices(
  db: Db,
  list: Service[],
  bundleVersion: 1 | 2,
): Promise<{ created: number; updated: number }> {
  return db.transaction(async (tx) => {
    let created = 0;
    let updated = 0;
    for (const input of list) {
      const now = new Date();
      // Leaving the key column slug out of the update keeps foreign-key checks on services unblocked.
      const { slug: _, ...fields } = input;
      const set =
        bundleVersion === 1
          ? {
              ...fields,
              rules: sql`${services.rules}`,
              llmThreshold: sql`${services.llmThreshold}`,
              rulesUpdatedAt: activeUpdatedAt(input.active, now),
              updatedAt: now,
            }
          : { ...fields, rulesUpdatedAt: rulesUpdatedAt(input, now), updatedAt: now };
      const [row] = await tx
        .insert(services)
        .values(input)
        .onConflictDoUpdate({ target: services.slug, set })
        .returning({ inserted: sql<boolean>`(xmax = 0)` });
      if (row?.inserted) created++;
      else updated++;
    }
    return { created, updated };
  });
}
