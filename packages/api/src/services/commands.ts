import type {
  FrozenServiceField,
  ServiceCreate,
  ServiceFieldPatch,
  ServiceState,
  ServiceView,
} from "@willy/shared";
import type { Db } from "../db/client";
import type { Tx } from "../jobs/queue";
import type { Actor, ChangedSince } from "../offer/actor";
import {
  deleteService,
  frozenFieldsChanged,
  getServiceView,
  insertService,
  nameTakenByOther,
  patchService,
  serviceMatching,
  setServiceActive,
} from "./repo";

export type FieldIssue = { path: (string | number)[]; message: string };

export type OfferRefusal =
  | { error: "not_found" }
  | { error: "slug_taken" }
  | { error: "name_taken"; issues: FieldIssue[] }
  | ChangedSince
  | { error: "service_frozen"; fields: FrozenServiceField[] }
  | { error: "service_activated" };

export type ServiceWrite = { ok: true; service: ServiceView; unchanged: boolean } | OfferRefusal;

export type ServiceDeleted = {
  ok: true;
  unchanged: boolean;
  /** The deleted service's name; null when no service had the slug. */
  name: string | null;
  state: "deleted";
  service: null;
};

const NAME_TAKEN: { error: "name_taken"; issues: FieldIssue[] } = {
  error: "name_taken",
  issues: [{ path: ["name"], message: "Another service has this name; choose a new name." }],
};

const written = (service: ServiceView): ServiceWrite => ({ ok: true, service, unchanged: false });

const kept = (service: ServiceView): ServiceWrite => ({ ok: true, service, unchanged: true });

/** Creates an unactivated service; resending an existing slug with the same fields is unchanged. */
export async function createServiceCommand(
  db: Db,
  input: ServiceCreate,
  actor: Actor,
  now: Date,
): Promise<ServiceWrite> {
  const out = await db.transaction(
    async (tx): Promise<typeof NAME_TAKEN | { created: ServiceView | null }> => {
      if (await nameTakenByOther(tx, input.name, input.slug)) return NAME_TAKEN;
      return { created: await insertService(tx, input, actor, now) };
    },
  );
  if ("error" in out) return out;
  if (out.created) return written(out.created);
  const { slug, ...fields } = input;
  const existing = await serviceMatching(db, slug, fields);
  if (existing?.same) return kept(existing.view);
  return { error: "slug_taken" };
}

/** Edits the sent fields of the service stamped `basedOn`; an identical save is unchanged, a moved stamp is changed_since. */
export function editService(
  db: Db,
  slug: string,
  patch: ServiceFieldPatch,
  basedOn: string,
  actor: Actor,
  now: Date,
): Promise<ServiceWrite> {
  return editServiceOnce(db, slug, patch, basedOn, actor, now, true);
}

/** One attempt at the edit; `retry` allows one more when the row moved between the write and the re-read. */
async function editServiceOnce(
  db: Db,
  slug: string,
  patch: ServiceFieldPatch,
  basedOn: string,
  actor: Actor,
  now: Date,
  retry: boolean,
): Promise<ServiceWrite> {
  const out = await db.transaction((tx) =>
    editAttempt(tx, slug, patch, new Date(basedOn), actor, now),
  );
  if (out === "moved") {
    if (retry) return editServiceOnce(db, slug, patch, basedOn, actor, now, false);
    throw new Error("service edit matched no row, yet the stored row accepts it");
  }
  return out;
}

/** The edit in one transaction; "moved" when no row matched, yet the stored row accepts it. */
async function editAttempt(
  tx: Tx,
  slug: string,
  patch: ServiceFieldPatch,
  stamp: Date,
  actor: Actor,
  now: Date,
): Promise<ServiceWrite | "moved"> {
  const nameClash = patch.name !== undefined && (await nameTakenByOther(tx, patch.name, slug));
  if (!nameClash) {
    const updated = await patchService(tx, slug, patch, stamp, actor, now);
    if (updated) return written(updated);
  }
  const current = await serviceMatching(tx, slug, patch);
  if (!current) return { error: "not_found" };
  if (current.same) return kept(current.view);
  if (current.row.updatedAt.getTime() !== stamp.getTime()) {
    const { updatedBy: by, updatedAt: at, updatedVia: via } = current.view;
    return { error: "changed_since", by, at, via };
  }
  const fields = frozenFieldsChanged(current.row, patch);
  if (fields.length > 0) return { error: "service_frozen", fields };
  return nameClash ? NAME_TAKEN : "moved";
}

/** Activates, deactivates or deletes a service; asking for the state it is in is unchanged, and so is deleting a missing slug. */
export async function setServiceState(
  db: Db,
  slug: string,
  to: "active" | "inactive",
  actor: Actor,
  now: Date,
): Promise<ServiceWrite>;
export async function setServiceState(
  db: Db,
  slug: string,
  to: ServiceState,
  actor: Actor,
  now: Date,
): Promise<ServiceWrite | ServiceDeleted>;
export async function setServiceState(
  db: Db,
  slug: string,
  to: ServiceState,
  actor: Actor,
  now: Date,
): Promise<ServiceWrite | ServiceDeleted> {
  if (to === "deleted") {
    const outcome = await deleteService(db, slug);
    if (outcome === "activated") return { error: "service_activated" };
    if (outcome === "not_found") {
      return { ok: true, unchanged: true, name: null, state: "deleted", service: null };
    }
    return { ok: true, unchanged: false, name: outcome.deleted, state: "deleted", service: null };
  }
  const changed = await setServiceActive(db, slug, to === "active", actor, now);
  if (changed) return written(changed);
  const current = await getServiceView(db, slug);
  return current ? kept(current) : { error: "not_found" };
}
