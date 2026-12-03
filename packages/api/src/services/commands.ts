import type {
  FrozenServiceField,
  Rule,
  ServiceCreate,
  ServiceFieldPatch,
  ServiceState,
  ServiceView,
} from "@willy/shared";
import { checkRules, industryKeysOfRules } from "@willy/shared/cel";
import type { Db } from "../db/client";
import { lockLiveKeys } from "../industry/anchors";
import type { Tx } from "../jobs/queue";
import type { Actor, ChangedSince } from "../offer/actor";
import { bumpRankEpoch } from "../settings/repo";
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

export type RuleIssue = { path: (string | number)[]; message: string };

export type OfferRefusal =
  | { error: "not_found" }
  | { error: "invalid"; issues: RuleIssue[] }
  | { error: "slug_taken" }
  | { error: "name_taken"; issues: RuleIssue[] }
  | ChangedSince
  | { error: "service_frozen"; fields: FrozenServiceField[] }
  | { error: "service_activated" };

export type ServiceWrite =
  | { ok: true; service: ServiceView; unchanged: boolean; rescoring: boolean }
  | OfferRefusal;

export type ServiceDeleted = {
  ok: true;
  unchanged: boolean;
  /** The deleted service's name; null when no service had the slug. */
  name: string | null;
  state: "deleted";
  service: null;
  rescoring: false;
};

/** The checker's complaints about a rule list, each path prefixed with `prefix`; with `industries`, the live keys, a key outside it is unknown. */
export function ruleIssues(
  rules: Rule[],
  prefix: (string | number)[] = [],
  industries?: ReadonlySet<string>,
): RuleIssue[] {
  return checkRules(rules, industries).map((i) => ({ ...i, path: [...prefix, ...i.path] }));
}

/** `ruleIssues` against the live anchors, whose rows the rules name stay locked FOR SHARE until the save commits; the save takes them before its service row. */
async function savedRuleIssues(tx: Tx, rules: Rule[]): Promise<RuleIssue[]> {
  return ruleIssues(rules, [], await lockLiveKeys(tx, industryKeysOfRules(rules)));
}

const NAME_TAKEN: { error: "name_taken"; issues: RuleIssue[] } = {
  error: "name_taken",
  issues: [{ path: ["name"], message: "Another service has this name; choose a new name." }],
};

const written = (service: ServiceView, rescoring: boolean): ServiceWrite => ({
  ok: true,
  service,
  unchanged: false,
  rescoring,
});

const kept = (service: ServiceView): ServiceWrite => ({
  ok: true,
  service,
  unchanged: true,
  rescoring: false,
});

/** Creates an unactivated service; resending an existing slug with the same fields is unchanged. */
export async function createServiceCommand(
  db: Db,
  input: ServiceCreate,
  actor: Actor,
  now: Date,
): Promise<ServiceWrite> {
  const out = await db.transaction(
    async (
      tx,
    ): Promise<
      | { error: "invalid"; issues: RuleIssue[] }
      | typeof NAME_TAKEN
      | { created: ServiceView | null }
    > => {
      const issues = await savedRuleIssues(tx, input.rules);
      if (issues.length > 0) return { error: "invalid", issues };
      if (await nameTakenByOther(tx, input.name, input.slug)) return NAME_TAKEN;
      return { created: await insertService(tx, input, actor, now) };
    },
  );
  if ("error" in out) return out;
  if (out.created) {
    await bumpRankEpoch(db, now);
    return written(out.created, false);
  }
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
  if ("ok" in out && !out.unchanged) await bumpRankEpoch(db, now);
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
  if (patch.rules) {
    const issues = await savedRuleIssues(tx, patch.rules);
    if (issues.length > 0) return { error: "invalid", issues };
  }
  const nameClash = patch.name !== undefined && (await nameTakenByOther(tx, patch.name, slug));
  if (!nameClash) {
    const updated = await patchService(tx, slug, patch, stamp, actor, now);
    if (updated) return written(updated.view, updated.rulesChanged);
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
      return {
        ok: true,
        unchanged: true,
        name: null,
        state: "deleted",
        service: null,
        rescoring: false,
      };
    }
    await bumpRankEpoch(db, now);
    const name = outcome.deleted;
    return { ok: true, unchanged: false, name, state: "deleted", service: null, rescoring: false };
  }
  const changed = await setServiceActive(db, slug, to === "active", actor, now);
  if (changed) {
    await bumpRankEpoch(db, now);
    return written(changed, true);
  }
  const current = await getServiceView(db, slug);
  return current ? kept(current) : { error: "not_found" };
}
