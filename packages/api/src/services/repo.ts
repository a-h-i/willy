import type { Service } from "@willy/shared";
import { asc, desc, eq, sql } from "drizzle-orm";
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
    rules: [],
    llmThreshold: 25,
  };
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

export async function updateService(db: Db, slug: string, input: Service): Promise<Service | null> {
  const [row] = await db
    .update(services)
    .set({ ...input, updatedAt: new Date() })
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

/** Upserts every service by slug in one transaction. */
export async function importServices(
  db: Db,
  list: Service[],
): Promise<{ created: number; updated: number }> {
  return db.transaction(async (tx) => {
    let created = 0;
    let updated = 0;
    for (const input of list) {
      const [row] = await tx
        .insert(services)
        .values(input)
        .onConflictDoUpdate({ target: services.slug, set: { ...input, updatedAt: new Date() } })
        .returning({ inserted: sql<boolean>`(xmax = 0)` });
      if (row?.inserted) created++;
      else updated++;
    }
    return { created, updated };
  });
}
