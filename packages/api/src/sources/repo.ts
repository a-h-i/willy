import {
  type CreateSource,
  type Filters,
  SourceConfigSchemas,
  type SourceKind,
  type SourceView,
  SourceViewSchema,
  type UpdateSource,
} from "@willy/shared";
import { desc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client";
import { sourceRuns, sources } from "../db/schema";
import { enqueue } from "../jobs/queue";

type SourceRow = typeof sources.$inferSelect;

export class SourceNameTakenError extends Error {}
export class SourceConfigError extends Error {
  constructor(readonly issues: unknown[]) {
    super("invalid source config");
  }
}

async function lastRuns(db: Db, ids: string[]) {
  if (ids.length === 0) return new Map<string, typeof sourceRuns.$inferSelect>();
  const rows = await db
    .selectDistinctOn([sourceRuns.sourceId])
    .from(sourceRuns)
    .where(inArray(sourceRuns.sourceId, ids))
    .orderBy(sourceRuns.sourceId, desc(sourceRuns.startedAt));
  return new Map(rows.map((r) => [r.sourceId, r]));
}

async function toViews(db: Db, rows: SourceRow[]): Promise<SourceView[]> {
  const runs = await lastRuns(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((row) => {
    const run = runs.get(row.id);
    return SourceViewSchema.parse({
      id: row.id,
      kind: row.kind,
      name: row.name,
      config: row.config,
      filters: row.filters,
      filterVersion: row.filterVersion,
      intervalMinutes: row.intervalMinutes,
      maxNewPerRun: row.maxNewPerRun,
      enabled: row.enabled,
      lastRun: run
        ? {
            startedAt: run.startedAt.toISOString(),
            finishedAt: run.finishedAt?.toISOString() ?? null,
            found: run.found,
            dropped: run.dropped,
            created: run.created,
            merged: run.merged,
            dropReasons: run.dropReasons,
          }
        : null,
    });
  });
}

function sameJson(a: unknown, b: unknown): boolean {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v)
          .sort(([x], [y]) => (x < y ? -1 : 1))
          .map(([k, val]) => [k, canonical(val)]),
      );
    }
    return v;
  };
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

const isUniqueViolation = (err: unknown) =>
  typeof err === "object" &&
  err !== null &&
  ((err as { code?: string }).code === "23505" ||
    (err as { cause?: { code?: string } }).cause?.code === "23505");

export async function listSources(db: Db): Promise<SourceView[]> {
  return toViews(db, await db.select().from(sources).orderBy(sources.createdAt, sources.name));
}

async function viewOf(db: Db, id: string): Promise<SourceView | null> {
  const [row] = await db.select().from(sources).where(eq(sources.id, id));
  if (!row) return null;
  const [view] = await toViews(db, [row]);
  return view ?? null;
}

export async function createListSource(db: Db, input: CreateSource): Promise<SourceView> {
  try {
    const [row] = await db
      .insert(sources)
      .values({ kind: "list", ...input })
      .returning();
    const [view] = await toViews(db, row ? [row] : []);
    if (!view) throw new Error("source insert returned no row");
    return view;
  } catch (err) {
    if (isUniqueViolation(err)) throw new SourceNameTakenError();
    throw err;
  }
}

/** Updates a source; null when it does not exist. Filters bump `filterVersion` only when they change. */
export async function updateSource(
  db: Db,
  id: string,
  patch: UpdateSource,
  now: Date,
): Promise<SourceView | null> {
  const [row] = await db.select().from(sources).where(eq(sources.id, id));
  if (!row) return null;
  const set: Partial<typeof sources.$inferInsert> = { updatedAt: now };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.config !== undefined) {
    const parsed = SourceConfigSchemas[row.kind as SourceKind].safeParse(patch.config);
    if (!parsed.success) throw new SourceConfigError(parsed.error.issues);
    set.config = parsed.data;
  }
  if (patch.filters !== undefined && !sameJson(patch.filters, row.filters as Filters)) {
    set.filters = patch.filters;
    set.filterVersion = row.filterVersion + 1;
  }
  if (patch.intervalMinutes !== undefined) set.intervalMinutes = patch.intervalMinutes;
  if (patch.maxNewPerRun !== undefined) set.maxNewPerRun = patch.maxNewPerRun;
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  try {
    await db.update(sources).set(set).where(eq(sources.id, id));
  } catch (err) {
    if (isUniqueViolation(err)) throw new SourceNameTakenError();
    throw err;
  }
  return viewOf(db, id);
}

/** Deletes a source: "missing", "seeded" for non-list kinds, or "deleted". */
export async function deleteSource(db: Db, id: string): Promise<"missing" | "seeded" | "deleted"> {
  const [row] = await db.select({ kind: sources.kind }).from(sources).where(eq(sources.id, id));
  if (!row) return "missing";
  if (row.kind !== "list") return "seeded";
  await db.delete(sources).where(eq(sources.id, id));
  return "deleted";
}

/** Queues a source run, or returns the active one; null when the source does not exist. */
export async function runSourceNow(db: Db, id: string, now: Date): Promise<string | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(sources).where(eq(sources.id, id));
    if (!row) return null;
    const { id: jobId, created } = await enqueue(
      tx,
      "source_run",
      { sourceId: row.id, kind: row.kind, config: row.config },
      { now, idempotencyKey: `source:${row.id}` },
    );
    if (created) await tx.update(sources).set({ lastRunAt: now }).where(eq(sources.id, row.id));
    return jobId;
  });
}
