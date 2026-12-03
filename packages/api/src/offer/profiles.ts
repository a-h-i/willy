import type {
  CustomerProfileFieldPatch,
  CustomerProfileFields,
  CustomerProfileView,
} from "@willy/shared";
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { customerProfileServices, customerProfiles, services } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import type { Actor, ChangedSince } from "./actor";
import type { Invalid } from "./who-we-are";

export type ProfileWrite =
  | { ok: true; profile: CustomerProfileView | null; unchanged: boolean }
  | { error: "not_found" | "name_taken" }
  | Invalid
  | ChangedSince;

type Row = typeof customerProfiles.$inferSelect;
type ViewRow = Row & { byName: string | null; services: { slug: string; name: string }[] };
type Field = Exclude<keyof CustomerProfileFieldPatch, "serviceSlugs">;

/** The profile's linked service slugs, sorted, as jsonb. */
const linkedSlugs = sql`(SELECT COALESCE(jsonb_agg(s.slug ORDER BY s.slug), '[]'::jsonb)
  FROM customer_profile_services l JOIN services s ON s.id = l.service_id
  WHERE l.profile_id = customer_profiles.id)`;

/** A profile's columns, the name of the user who changed it last, and its services by name. */
function viewColumns() {
  return {
    id: customerProfiles.id,
    name: customerProfiles.name,
    sizeMin: customerProfiles.sizeMin,
    sizeMax: customerProfiles.sizeMax,
    regions: customerProfiles.regions,
    stages: customerProfiles.stages,
    industries: customerProfiles.industries,
    roleKinds: customerProfiles.roleKinds,
    titles: customerProfiles.titles,
    pains: customerProfiles.pains,
    triggers: customerProfiles.triggers,
    createdAt: customerProfiles.createdAt,
    updatedAt: customerProfiles.updatedAt,
    updatedBy: customerProfiles.updatedBy,
    updatedVia: customerProfiles.updatedVia,
    byName: sql<
      string | null
    >`(SELECT name FROM users WHERE users.id = customer_profiles.updated_by)`,
    services: sql<{ slug: string; name: string }[]>`(SELECT COALESCE(
      jsonb_agg(jsonb_build_object('slug', s.slug, 'name', s.name) ORDER BY s.name), '[]'::jsonb)
      FROM customer_profile_services l JOIN services s ON s.id = l.service_id
      WHERE l.profile_id = customer_profiles.id)`,
  };
}

function toView(row: ViewRow): CustomerProfileView {
  return {
    id: row.id,
    name: row.name,
    sizeMin: row.sizeMin,
    sizeMax: row.sizeMax,
    regions: row.regions,
    stages: row.stages,
    industries: row.industries,
    roleKinds: row.roleKinds,
    titles: row.titles,
    pains: row.pains,
    triggers: row.triggers,
    services: row.services,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy:
      row.updatedBy && row.byName !== null ? { id: row.updatedBy, name: row.byName } : null,
    updatedVia: row.updatedVia,
  };
}

export async function listProfiles(db: DbOrTx): Promise<CustomerProfileView[]> {
  const rows = await db
    .select(viewColumns())
    .from(customerProfiles)
    .orderBy(asc(customerProfiles.name));
  return rows.map(toView);
}

const sortedUnique = (slugs: string[]) => [...new Set(slugs)].sort();

/** Every field `patch` sends equals the stored one; `serviceSlugs` compares as a set. */
function sentFieldsEqual(patch: CustomerProfileFieldPatch): SQL {
  const equal = Object.entries(patch).flatMap(([key, value]) => {
    if (value === undefined) return [];
    if (key === "serviceSlugs") {
      return [sql`${linkedSlugs} = ${JSON.stringify(sortedUnique(value as string[]))}::jsonb`];
    }
    const column = customerProfiles[key as Field];
    if (Array.isArray(value)) return [sql`to_jsonb(${column}) = ${JSON.stringify(value)}::jsonb`];
    return [sql`${column} IS NOT DISTINCT FROM ${value}`];
  });
  return equal.length === 0 ? sql`true` : sql`(${sql.join(equal, sql` AND `)})`;
}

/** The ids of the services under `slugs`, key-share locked in slug order, or the invalid refusal naming the first unknown one. */
async function serviceIds(db: DbOrTx, slugs: string[]): Promise<string[] | Invalid> {
  const wanted = sortedUnique(slugs);
  if (wanted.length === 0) return [];
  // Lock order: service rows, then the profile's links, as a service delete takes them.
  const found = await db
    .select({ id: services.id, slug: services.slug })
    .from(services)
    .where(inArray(services.slug, wanted))
    .orderBy(asc(services.slug))
    .for("key share");
  const known = new Set(found.map((s) => s.slug));
  const unknown = wanted.filter((s) => !known.has(s));
  if (unknown.length > 0) {
    const issues = unknown.map((s) => ({
      path: ["serviceSlugs"],
      message: `Unknown service: ${s}`,
    }));
    return { error: "invalid", issues };
  }
  return found.map((s) => s.id);
}

async function replaceLinks(tx: Tx, profileId: string, ids: string[]) {
  await tx.delete(customerProfileServices).where(eq(customerProfileServices.profileId, profileId));
  if (ids.length === 0) return;
  await tx
    .insert(customerProfileServices)
    .values(ids.map((serviceId) => ({ profileId, serviceId })));
}

const stamped = (actor: Actor, now: Date) => ({
  updatedAt: now,
  updatedBy: actor.userId,
  updatedVia: actor.via,
});

/** The stored profile matching `where`, and whether every field `patch` sends equals it. */
async function profileMatching(db: DbOrTx, where: SQL, patch: CustomerProfileFieldPatch) {
  const [found] = await db
    .select({ ...viewColumns(), same: sql<boolean>`${sentFieldsEqual(patch)}` })
    .from(customerProfiles)
    .where(where);
  if (!found) return null;
  const { same, ...row } = found;
  return { view: toView(row), same };
}

const pgCode = (err: unknown) =>
  ((err instanceof Error ? (err.cause ?? err) : err) as { code?: string }).code;

type Refusal = Exclude<ProfileWrite, { ok: true }>;

/** The refusal for a constraint the write broke, or null to rethrow. */
function constraintRefusal(err: unknown): Refusal | null {
  const code = pgCode(err);
  if (code === "23505") return { error: "name_taken" };
  if (code === "23514") {
    const message = "Must be at least the minimum size";
    return { error: "invalid", issues: [{ path: ["sizeMax"], message }] };
  }
  return null;
}

class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.error);
  }
}

/** Runs `write` in one transaction with the ids of `slugs` resolved in it; a broken constraint becomes its refusal, a service deleted meanwhile an invalid one naming it. */
async function inTransaction(
  db: Db,
  slugs: string[] | undefined,
  write: (tx: Tx, ids: string[] | null) => Promise<CustomerProfileView | null>,
): Promise<{ written: CustomerProfileView | null } | Refusal> {
  try {
    return await db.transaction(async (tx) => {
      const ids = slugs ? await serviceIds(tx, slugs) : null;
      if (ids && "error" in ids) throw new Refused(ids);
      return { written: await write(tx, ids) };
    });
  } catch (err) {
    if (err instanceof Refused) return err.refusal;
    if (pgCode(err) === "23503" && slugs) {
      const ids = await serviceIds(db, slugs);
      if ("error" in ids) return ids;
    }
    const refusal = constraintRefusal(err);
    if (refusal) return refusal;
    throw err;
  }
}

/** The profile under `id` as its writer's transaction sees it. */
const viewIn = async (tx: Tx, id: string) =>
  (await profileMatching(tx, eq(customerProfiles.id, id), {}))?.view ?? null;

/** Creates a profile and its links; an existing name with the same fields and links is unchanged. */
export async function createProfile(
  db: Db,
  fields: CustomerProfileFields,
  actor: Actor,
  now: Date,
): Promise<ProfileWrite> {
  const { serviceSlugs, ...columns } = fields;
  const out = await inTransaction(db, serviceSlugs, async (tx, ids) => {
    const [row] = await tx
      .insert(customerProfiles)
      .values({ ...columns, createdAt: now, ...stamped(actor, now) })
      .onConflictDoNothing({ target: customerProfiles.name })
      .returning({ id: customerProfiles.id });
    if (!row) return null;
    await replaceLinks(tx, row.id, ids ?? []);
    return viewIn(tx, row.id);
  });
  if (!("written" in out)) return out;
  if (out.written) {
    touch(db, { kind: "settings" });
    return { ok: true, profile: out.written, unchanged: false };
  }
  const existing = await profileMatching(db, eq(customerProfiles.name, fields.name), fields);
  if (existing?.same) return { ok: true, profile: existing.view, unchanged: true };
  return { error: "name_taken" };
}

/** Edits the sent fields of the profile stamped `basedOn`, replacing its links when `serviceSlugs` is sent; an identical save is unchanged, a moved stamp is changed_since. */
export function editProfile(
  db: Db,
  id: string,
  patch: CustomerProfileFieldPatch,
  basedOn: string,
  actor: Actor,
  now: Date,
): Promise<ProfileWrite> {
  return editProfileOnce(db, id, patch, basedOn, actor, now, true);
}

/** One attempt at the edit; `retry` allows one more when the row moved between the write and the re-read. */
async function editProfileOnce(
  db: Db,
  id: string,
  patch: CustomerProfileFieldPatch,
  basedOn: string,
  actor: Actor,
  now: Date,
  retry: boolean,
): Promise<ProfileWrite> {
  const { serviceSlugs, ...columns } = patch;
  const stamp = new Date(basedOn);
  const out = await inTransaction(db, serviceSlugs, async (tx, ids) => {
    const [row] = await tx
      .update(customerProfiles)
      .set({ ...columns, ...stamped(actor, now) })
      .where(
        and(
          eq(customerProfiles.id, id),
          eq(customerProfiles.updatedAt, stamp),
          sql`NOT ${sentFieldsEqual(patch)}`,
        ),
      )
      .returning({ id: customerProfiles.id });
    if (!row) return null;
    if (ids) await replaceLinks(tx, row.id, ids);
    return viewIn(tx, row.id);
  });
  if (!("written" in out)) return out;
  if (out.written) {
    touch(db, { kind: "settings" });
    return { ok: true, profile: out.written, unchanged: false };
  }
  const current = await profileMatching(db, eq(customerProfiles.id, id), patch);
  if (!current) return { error: "not_found" };
  if (current.same) return { ok: true, profile: current.view, unchanged: true };
  if (current.view.updatedAt !== stamp.toISOString()) {
    const { updatedBy: by, updatedAt: at, updatedVia: via } = current.view;
    return { error: "changed_since", by, at, via };
  }
  if (retry) return editProfileOnce(db, id, patch, basedOn, actor, now, false);
  throw new Error("profile edit matched no row, yet the stored row accepts it");
}

/** Deletes a profile and its links; a missing one is unchanged. */
export async function deleteProfile(db: Db, id: string): Promise<{ ok: true; unchanged: boolean }> {
  const rows = await db
    .delete(customerProfiles)
    .where(eq(customerProfiles.id, id))
    .returning({ id: customerProfiles.id });
  if (rows.length > 0) touch(db, { kind: "settings" });
  return { ok: true, unchanged: rows.length === 0 };
}
