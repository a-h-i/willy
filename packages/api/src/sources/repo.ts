import {
  type CreateSource,
  type Filters,
  type ManualAdd,
  ManualAddSchema,
  SourceConfigSchemas,
  type SourceKind,
  type SourceView,
  SourceViewSchema,
  type UpdateSource,
} from "@willy/shared";
import { desc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, companySources, sourceRuns, sources, users } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { sameJson } from "../json";
import { touch } from "../live/touch";

type SourceRow = typeof sources.$inferSelect;

export class SourceNameTakenError extends Error {}
export class SourceConfigError extends Error {
  constructor(readonly issues: unknown[]) {
    super("invalid source config");
  }
}

const MANUAL_LOCKED_FIELDS = [
  "config",
  "filters",
  "intervalMinutes",
  "maxNewPerRun",
  "enabled",
] as const;
const MANUAL_LOCKED_MESSAGE = "The Manual source has no schedule or filters.";

async function lastRuns(db: Db, ids: string[]) {
  if (ids.length === 0) return new Map<string, typeof sourceRuns.$inferSelect>();
  const rows = await db
    .selectDistinctOn([sourceRuns.sourceId])
    .from(sourceRuns)
    .where(inArray(sourceRuns.sourceId, ids))
    .orderBy(sourceRuns.sourceId, desc(sourceRuns.startedAt));
  return new Map(rows.map((r) => [r.sourceId, r]));
}

const RECENT_ADDS = 50;

/** The Manual source's latest adds, newest first, with who added each and what came of it. */
async function recentAdds(db: Db, sourceId: string): Promise<ManualAdd[]> {
  const rows = await db
    .select({
      id: sourceRuns.id,
      domain: sourceRuns.domain,
      at: sourceRuns.startedAt,
      created: sourceRuns.created,
      dropReasons: sourceRuns.dropReasons,
      userId: users.id,
      userName: users.name,
      companyId: companies.id,
    })
    .from(sourceRuns)
    .leftJoin(users, eq(users.id, sourceRuns.addedBy))
    .leftJoin(companies, eq(companies.sourceRunId, sourceRuns.id))
    .where(eq(sourceRuns.sourceId, sourceId))
    .orderBy(desc(sourceRuns.startedAt), desc(sourceRuns.id))
    .limit(RECENT_ADDS);
  return rows.map((r) => ({
    id: r.id,
    domain: r.domain ?? "",
    at: r.at.toISOString(),
    by: r.userId && r.userName ? { id: r.userId, name: r.userName } : null,
    outcome: ManualAddSchema.shape.outcome.parse(
      r.created > 0 ? "added" : Object.keys(r.dropReasons)[0],
    ),
    companyId: r.companyId,
  }));
}

async function toViews(db: Db, rows: SourceRow[]): Promise<SourceView[]> {
  const ids = rows.map((r) => r.id);
  const manual = rows.find((r) => r.kind === "manual");
  const [runs, adds] = await Promise.all([
    lastRuns(db, ids),
    manual ? recentAdds(db, manual.id) : [],
  ]);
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
      // The Manual source has no switch: it is always on.
      enabled: row.enabled || row.kind === "manual",
      weight: row.weight,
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
      ...(row.kind === "manual" ? { recentAdds: adds } : {}),
    });
  });
}

/** Records that the sources changed. */
function touchSources(db: DbOrTx): void {
  touch(db, { kind: "sources" });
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
    touchSources(db);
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
  if (row.kind === "manual") {
    const refused = MANUAL_LOCKED_FIELDS.filter((field) => patch[field] !== undefined);
    if (refused.length > 0)
      throw new SourceConfigError(
        refused.map((field) => ({ path: [field], message: MANUAL_LOCKED_MESSAGE })),
      );
  }
  const set: Partial<typeof sources.$inferInsert> = { updatedAt: now };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.config !== undefined) {
    const parsed = SourceConfigSchemas[row.kind as SourceKind].safeParse(patch.config);
    if (!parsed.success)
      throw new SourceConfigError(
        parsed.error.issues.map((i) => ({ ...i, path: ["config", ...i.path] })),
      );
    set.config = parsed.data;
  }
  if (patch.filters !== undefined && !sameJson(patch.filters, row.filters as Filters)) {
    set.filters = patch.filters;
    set.filterVersion = row.filterVersion + 1;
  }
  if (patch.intervalMinutes !== undefined) set.intervalMinutes = patch.intervalMinutes;
  if (patch.maxNewPerRun !== undefined) set.maxNewPerRun = patch.maxNewPerRun;
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  if (patch.weight !== undefined) set.weight = patch.weight;
  try {
    await db.update(sources).set(set).where(eq(sources.id, id));
    touchSources(db);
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
  await db.transaction(async (tx) => {
    await tx.select({ id: sources.id }).from(sources).where(eq(sources.id, id)).for("update");
    const linked = await tx
      .select({ id: companySources.companyId })
      .from(companySources)
      .where(eq(companySources.sourceId, id));
    await tx.delete(sources).where(eq(sources.id, id));
    touchSources(tx);
    for (const { id: companyId } of linked) {
      touch(tx, { kind: "card", companyId });
      touch(tx, { kind: "lead", companyId });
    }
  });
  return "deleted";
}
