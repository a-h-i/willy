import {
  FROZEN_SERVICE_FIELDS,
  type FrozenServiceField,
  type Service,
  type ServiceCreate,
  type ServiceFieldPatch,
  type ServiceView,
} from "@willy/shared";
import { checkRules, industryKeysOfRules } from "@willy/shared/cel";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../db/client";
import { services } from "../db/schema";
import { lockLiveKeys } from "../industry/anchors";
import type { DbOrTx } from "../jobs/queue";
import { touch } from "../live/touch";
import type { Actor } from "../offer/actor";

type Row = typeof services.$inferSelect;
type ViewRow = Row & { byName: string | null; profiles: { id: string; name: string }[] };

/** A service's columns plus the name of the user who changed it last. */
const VIEW_COLUMNS = {
  ...getTableColumns(services),
  byName: sql<string | null>`(SELECT name FROM users WHERE users.id = services.updated_by)`,
  profiles: sql<{ id: string; name: string }[]>`(SELECT COALESCE(
    jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name) ORDER BY p.name), '[]'::jsonb)
    FROM customer_profile_services l JOIN customer_profiles p ON p.id = l.profile_id
    WHERE l.service_id = services.id)`,
};

function toView(row: ViewRow): ServiceView {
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
    updatedAt: row.updatedAt.toISOString(),
    updatedBy:
      row.updatedBy && row.byName !== null ? { id: row.updatedBy, name: row.byName } : null,
    updatedVia: row.updatedVia,
    profiles: row.profiles,
  };
}

/** The columns that record who changed a service, through what and when. */
const stamped = (actor: Actor, now: Date) => ({
  updatedAt: now,
  updatedBy: actor.userId,
  updatedVia: actor.via,
});

/** The frozen fields `input` sends with a value other than the stored one; arrays compare in order. */
function frozenChanges(row: Row, input: Partial<Pick<Service, FrozenServiceField>>) {
  return FROZEN_SERVICE_FIELDS.filter(
    (f) => input[f] !== undefined && JSON.stringify(input[f]) !== JSON.stringify(row[f]),
  );
}

type EditableField = keyof ServiceFieldPatch;

/** The stored `field` equals `value`; arrays compare in order. */
function storedEquals(
  field: EditableField,
  value: NonNullable<ServiceFieldPatch[EditableField]>,
): SQL {
  const column = services[field];
  if (field === "rules") return sql`${column} = ${JSON.stringify(value)}::jsonb`;
  if (Array.isArray(value)) return sql`to_jsonb(${column}) = ${JSON.stringify(value)}::jsonb`;
  return sql`${column} = ${value}`;
}

/** Every field `input` sends equals its stored value; true when it sends none. */
export function sentFieldsEqual(input: ServiceFieldPatch): SQL {
  const equal = (Object.keys(input) as EditableField[]).flatMap((f) => {
    const value = input[f];
    return value === undefined ? [] : [storedEquals(f, value)];
  });
  return equal.length === 0 ? sql`true` : sql`(${sql.join(equal, sql` AND `)})`;
}

/** The row is unactivated, or every frozen field `input` sends equals the stored one; undefined when it sends none. */
function frozenUnchanged(input: Partial<Pick<Service, FrozenServiceField>>): SQL | undefined {
  const unchanged = FROZEN_SERVICE_FIELDS.flatMap((f) => {
    const value = input[f];
    return value === undefined ? [] : [storedEquals(f, value)];
  });
  if (unchanged.length === 0) return undefined;
  return sql`(${services.activatedAt} IS NULL OR (${sql.join(unchanged, sql` AND `)}))`;
}

/** The stamp columns moved to `now` and `actor` when a sent field differs from the stored one, else kept. */
function stampedWhenChanged(
  input: ServiceFieldPatch & { active: boolean },
  actor: Actor,
  now: Date,
) {
  const { active, ...fields } = input;
  const changed = sql`(NOT ${sentFieldsEqual(fields)} OR ${services.active} <> ${active})`;
  return {
    updatedAt: sql`CASE WHEN ${changed} THEN ${now.toISOString()}::timestamptz
      ELSE ${services.updatedAt} END`,
    updatedBy: sql`CASE WHEN ${changed} THEN ${actor.userId}::uuid ELSE ${services.updatedBy} END`,
    updatedVia: sql`CASE WHEN ${changed} THEN ${actor.via} ELSE ${services.updatedVia} END`,
  };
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

export type ServiceImportOutcome =
  | { created: number; updated: number }
  | { frozen: { slug: string; fields: FrozenServiceField[] }[] }
  | { issues: { path: (string | number)[]; message: string }[] }
  | { nameIssues: { path: (string | number)[]; message: string }[] };

export async function listServices(db: DbOrTx): Promise<ServiceView[]> {
  const rows = await db
    .select(VIEW_COLUMNS)
    .from(services)
    .orderBy(desc(services.priorityWeight), asc(services.name));
  return rows.map(toView);
}

/** `rulesUpdatedAt` moved to `now` when a sent rules or threshold value differs from the stored one. */
function patchRulesUpdatedAt(patch: ServiceFieldPatch, now: Date): SQL {
  const changed = [
    patch.rules !== undefined &&
      sql`${services.rules} IS DISTINCT FROM ${JSON.stringify(patch.rules)}::jsonb`,
    patch.llmThreshold !== undefined && sql`${services.llmThreshold} <> ${patch.llmThreshold}`,
  ].filter((c): c is SQL => c !== false);
  if (changed.length === 0) return sql`${services.rulesUpdatedAt}`;
  return sql`CASE WHEN ${sql.join(changed, sql` OR `)}
    THEN ${now.toISOString()}::timestamptz ELSE ${services.rulesUpdatedAt} END`;
}

export async function getServiceView(db: Db, slug: string): Promise<ServiceView | null> {
  const [row] = await db.select(VIEW_COLUMNS).from(services).where(eq(services.slug, slug));
  return row ? toView(row) : null;
}

/** Inserts an unactivated service; null when the slug is taken. */
export async function insertService(
  db: DbOrTx,
  input: ServiceCreate,
  actor: Actor,
  now: Date,
): Promise<ServiceView | null> {
  const [row] = await db
    .insert(services)
    .values({
      ...input,
      active: false,
      activatedAt: null,
      createdAt: now,
      rulesUpdatedAt: now,
      ...stamped(actor, now),
    })
    .onConflictDoNothing({ target: services.slug })
    .returning(VIEW_COLUMNS);
  if (!row) return null;
  touch(db, { kind: "settings" });
  return toView(row);
}

/** Whether a service other than `exceptSlug` has this name, ignoring case and surrounding spaces. */
export async function nameTakenByOther(
  db: DbOrTx,
  name: string,
  exceptSlug: string,
): Promise<boolean> {
  const [row] = await db
    .select({ one: sql<number>`1` })
    .from(services)
    .where(
      and(
        sql`lower(btrim(${services.name})) = lower(btrim(${name}))`,
        ne(services.slug, exceptSlug),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The stored service under `slug` and whether every field `input` sends equals it. */
export async function serviceMatching(
  db: DbOrTx,
  slug: string,
  input: ServiceFieldPatch,
): Promise<{ view: ServiceView; row: Row; same: boolean } | null> {
  const [found] = await db
    .select({ ...VIEW_COLUMNS, same: sql<boolean>`${sentFieldsEqual(input)}` })
    .from(services)
    .where(eq(services.slug, slug));
  if (!found) return null;
  const { same, ...row } = found;
  return { view: toView(row), row, same };
}

/** Applies the patch in one conditional update, only to the row stamped `basedOn`, when some sent field differs and an activated service keeps its frozen fields; null when no row matched. */
export async function patchService(
  db: DbOrTx,
  slug: string,
  patch: ServiceFieldPatch,
  basedOn: Date,
  actor: Actor,
  now: Date,
): Promise<{ view: ServiceView; rulesChanged: boolean } | null> {
  const [row] = await db
    .update(services)
    .set({ ...patch, rulesUpdatedAt: patchRulesUpdatedAt(patch, now), ...stamped(actor, now) })
    .where(
      and(
        eq(services.slug, slug),
        eq(services.updatedAt, basedOn),
        sql`NOT ${sentFieldsEqual(patch)}`,
        frozenUnchanged(patch),
      ),
    )
    .returning({
      ...VIEW_COLUMNS,
      rulesChanged: sql<boolean>`(old.rules IS DISTINCT FROM new.rules
        OR old.llm_threshold IS DISTINCT FROM new.llm_threshold)`,
    });
  if (!row) return null;
  touch(db, { kind: "settings" });
  const { rulesChanged, ...view } = row;
  return { view: toView(view), rulesChanged };
}

/** The frozen fields `patch` would change on the stored service. */
export const frozenFieldsChanged = (row: Row, patch: ServiceFieldPatch) =>
  row.activatedAt ? frozenChanges(row, patch) : [];

/** Sets the active flag when it differs; activation stamps `activatedAt` once, and the change moves `rulesUpdatedAt` so the rules sweep re-scores; null when nothing changed. */
export async function setServiceActive(
  db: Db,
  slug: string,
  active: boolean,
  actor: Actor,
  now: Date,
): Promise<ServiceView | null> {
  const [row] = await db
    .update(services)
    .set({
      active,
      ...(active ? { activatedAt: activatedNow(now) } : {}),
      rulesUpdatedAt: now,
      ...stamped(actor, now),
    })
    .where(and(eq(services.slug, slug), ne(services.active, active)))
    .returning(VIEW_COLUMNS);
  if (!row) return null;
  touch(db, { kind: "settings" });
  return toView(row);
}

/** Deletes an unactivated service and answers its name; an activated service is never deleted. */
export async function deleteService(
  db: Db,
  slug: string,
): Promise<{ deleted: string } | "not_found" | "activated"> {
  const [row] = await db
    .delete(services)
    .where(and(eq(services.slug, slug), isNull(services.activatedAt)))
    .returning({ name: services.name });
  if (row) {
    touch(db, { kind: "settings" });
    return { deleted: row.name };
  }
  const [kept] = await db.select({ id: services.id }).from(services).where(eq(services.slug, slug));
  return kept ? "activated" : "not_found";
}

/** Upserts every service by slug in one transaction, or writes nothing when one would change a frozen field of an activated service or a version 2 rule names an unknown industry; a version 1 bundle carries no rules, so existing services keep their rules and threshold. */
export async function importServices(
  db: Db,
  list: Service[],
  bundleVersion: 1 | 2,
  actor: Actor,
  now: Date,
): Promise<ServiceImportOutcome> {
  try {
    return await importInTransaction(db, list, bundleVersion, actor, now);
  } catch (err) {
    if (err instanceof FrozenImport) return { frozen: err.frozen };
    throw err;
  }
}

const nameKey = (name: string) => name.trim().toLowerCase();

/** One issue per imported service whose name a service under another slug has, or an earlier imported service has. */
async function importNameIssues(db: DbOrTx, list: Service[]) {
  const stored = await db
    .select({ slug: services.slug, name: services.name })
    .from(services)
    .where(
      inArray(
        sql`lower(btrim(${services.name}))`,
        list.map((s) => nameKey(s.name)),
      ),
    );
  const seen = new Map<string, string>();
  const issues: { path: (string | number)[]; message: string }[] = [];
  list.forEach((s, i) => {
    const key = nameKey(s.name);
    const owner = seen.get(key) ?? stored.find((r) => nameKey(r.name) === key)?.slug;
    if (owner !== undefined && owner !== s.slug) {
      issues.push({
        path: ["services", i, "name"],
        message: "Another service has this name; choose a new name.",
      });
    }
    if (!seen.has(key)) seen.set(key, s.slug);
  });
  return issues;
}

async function importInTransaction(
  db: Db,
  list: Service[],
  bundleVersion: 1 | 2,
  actor: Actor,
  now: Date,
): Promise<ServiceImportOutcome> {
  return db.transaction(async (tx) => {
    if (bundleVersion === 2) {
      const live = await lockLiveKeys(tx, industryKeysOfRules(list.flatMap((s) => s.rules)));
      const issues = list.flatMap((s, i) =>
        checkRules(s.rules, live).map((issue) => ({
          ...issue,
          path: ["services", i, ...issue.path],
        })),
      );
      if (issues.length > 0) return { issues };
    }
    const nameIssues = await importNameIssues(tx, list);
    if (nameIssues.length > 0) return { nameIssues };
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
              ...stampedWhenChanged(
                { ...fields, rules: undefined, llmThreshold: undefined },
                actor,
                now,
              ),
            }
          : {
              ...fields,
              rulesUpdatedAt: rulesUpdatedAt(input, now),
              activatedAt,
              ...stampedWhenChanged(fields, actor, now),
            };
      const [row] = await tx
        .insert(services)
        .values({
          ...input,
          activatedAt: input.active ? now : null,
          createdAt: now,
          ...stamped(actor, now),
        })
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
    if (created > 0 || updated > 0) touch(tx, { kind: "settings" });
    return { created, updated };
  });
}
