import {
  CustomerProfileFieldsSchema,
  ServiceCreateSchema,
  ServicePatchSchema,
  ServiceSlugSchema,
  ServiceStateSchema,
  type ServiceView,
  StrictRuleListSchema,
  WhoWeAreTextSchema,
} from "@willy/shared";
import { z } from "zod";
import type { ChangedSince } from "../../offer/actor";
import { createProfile, deleteProfile, editProfile, type ProfileWrite } from "../../offer/profiles";
import { setWhoWeAre as saveWhoWeAre } from "../../offer/who-we-are";
import {
  createServiceCommand,
  editService,
  type ServiceDeleted,
  type ServiceWrite,
  setServiceState,
} from "../../services/commands";
import { asJson, eachItem, type ItemError, itemError } from "../items";
import { toolError, toolResult } from "../results";
import { defineTool, type ToolContext } from "../tool";
import { stateOf } from "./offer";

/** The annotations of a tool that writes the offer: it replaces what it is sent, and the same call again changes nothing. */
const OFFER_WRITE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

type Issue = { path: (string | number)[]; message: string };

const BasedOnInput = z.iso
  .datetime({ offset: true })
  .describe("the updatedAt the edit is made from, as get_offer or get_service_details returned it");

const SERVICE_NOT_FOUND_HINT = `inactive services: get_offer ${asJson({ includeInactive: true })}`;
const SLUG_TAKEN_HINT = `choose another slug, or update the existing service: save_services ${asJson({ items: [{ slug: "<slug>", update: { pitch: "…" }, basedOn: "…" }] })}`;
const SERVICE_NAME_TAKEN_HINT = `choose another name, or update the existing service: get_offer ${asJson({ includeInactive: true })}`;
const NAME_TAKEN_HINT = `choose another name, or update the existing profile: save_customer_profiles ${asJson({ items: [{ id: "<id>", update: { titles: ["…"] }, basedOn: "…" }] })}`;
const PROFILES_HINT = `profile ids are in get_offer ${asJson({})}`;

const fieldsOf = (issues: Issue[], prefix: string[]) =>
  issues.map((i) => ({ field: [...prefix, ...i.path].join("."), message: i.message }));

/** An item's `invalid` refusal naming each field by its path within the item. */
function invalid(issues: Issue[], hint: string, prefix: string[] = []): ItemError {
  const fields = fieldsOf(issues, prefix);
  const message = fields.map((f) => `\`${f.field}\`: ${f.message}`).join("; ");
  return itemError("invalid", message, hint, { fields });
}

/** A changed_since refusal naming who changed it, when and through what, with where to re-read it. */
function changedSince(what: string, c: ChangedSince, reread: string) {
  const hint = `changed by ${c.by?.name ?? "someone"} at ${c.at} via ${c.via ?? "an unknown client"}; re-read with ${reread} and reapply with the new updatedAt as basedOn`;
  return itemError("changed_since", `${what} changed since basedOn`, hint, {
    by: c.by,
    at: c.at,
    via: c.via,
  });
}

/** The fields sent beside the ones an item's mode allows, or missing from them. */
function shapeIssues(
  item: Record<string, unknown>,
  modes: { when: string; needs: string[] }[],
  usage: string,
): Issue[] {
  const mode = modes.find((m) => item[m.when] !== undefined) ?? modes[modes.length - 1];
  if (!mode) return [];
  const sent = Object.keys(item).filter((k) => item[k] !== undefined);
  const extra = sent.filter((k) => !mode.needs.includes(k));
  const missing = mode.needs.filter((k) => item[k] === undefined);
  return [
    ...extra.map((k) => ({ path: [k], message: `not with ${mode.when}; ${usage}` })),
    ...missing.map((k) => ({ path: [k], message: `required with ${mode.when}; ${usage}` })),
  ];
}

/** An optional field that also takes null, read as `empty`; its description gains "null clears it". */
const clearable = <T extends z.ZodType>(schema: T, empty: z.output<T>) => {
  const field = schema
    .nullable()
    .transform((value) => value ?? empty)
    .optional();
  return schema.description ? field.describe(`${schema.description}; null clears it`) : field;
};

const svc = ServiceCreateSchema.shape;
const patch = ServicePatchSchema.shape;

const ServiceCreateInput = z.strictObject({
  slug: svc.slug.describe("a new slug, lowercase letters, digits and dashes; never changes"),
  name: svc.name.describe("the service's name"),
  pitch: svc.pitch.describe("what the service promises, as drafts pitch it"),
  priceNotes: svc.priceNotes.describe('notes on price; "" for none'),
  targetSignals: svc.targetSignals.describe("evidence that a company may need the service"),
  disqualifiers: svc.disqualifiers.describe("evidence that a company does not need it"),
  priorityWeight: svc.priorityWeight.describe("0 to 1; higher ranks the service's fits first"),
  rules: StrictRuleListSchema.default([]).describe(
    "scoring rules as get_service_details returns them; [] for none",
  ),
  llmThreshold: svc.llmThreshold.describe(
    "the rule points a company needs before a model judges it",
  ),
});

const ServiceUpdateInput = z.strictObject({
  name: patch.name.describe("a new name; frozen once activated"),
  pitch: patch.pitch.describe("a new pitch; frozen once activated"),
  priceNotes: clearable(patch.priceNotes, "").describe("new price notes; null clears them"),
  targetSignals: clearable(patch.targetSignals, []).describe(
    "the full new list; null clears it; frozen once activated",
  ),
  disqualifiers: clearable(patch.disqualifiers, []).describe(
    "the full new list; null clears it; frozen once activated",
  ),
  priorityWeight: patch.priorityWeight.describe("0 to 1"),
  rules: clearable(StrictRuleListSchema, []).describe(
    "the full new rule list; null clears it; makes willy re-score",
  ),
  llmThreshold: patch.llmThreshold.describe("a new threshold; makes willy re-score"),
});

const ServiceItem = z.strictObject({
  create: ServiceCreateInput.optional().describe(
    "a new service's fields, as get_service_details returns them; send alone",
  ),
  slug: ServiceSlugSchema.optional().describe("the slug of the service to edit, from get_offer"),
  update: ServiceUpdateInput.optional().describe(
    "only the fields to change, with slug and basedOn",
  ),
  basedOn: BasedOnInput.optional(),
});
type ServiceItem = z.output<typeof ServiceItem>;

const SERVICE_MODES = [
  { when: "create", needs: ["create"] },
  { when: "update", needs: ["slug", "update", "basedOn"] },
];
const SERVICE_USAGE = "send { create } or { slug, update, basedOn }";

const serviceDetailsCall = (slug: string) => `get_service_details ${asJson({ slugs: [slug] })}`;

/** A saved service as an item reports it. */
const serviceSaved = (out: { service: ServiceView; unchanged: boolean; rescoring: boolean }) => ({
  ok: true as const,
  name: out.service.name,
  state: stateOf(out.service),
  updatedAt: out.service.updatedAt,
  unchanged: out.unchanged,
  rescoring: out.rescoring,
});

/** A refused service write with its hint. */
function serviceRefusal(
  slug: string,
  out: Exclude<ServiceWrite, { ok: true }>,
  prefix: string[],
): ItemError {
  switch (out.error) {
    case "not_found":
      return itemError("not_found", `no service with slug ${slug}`, SERVICE_NOT_FOUND_HINT);
    case "invalid":
      return invalid(out.issues, `signal keys: ${serviceDetailsCall(slug)}`, prefix);
    case "slug_taken":
      return itemError("slug_taken", `another service has the slug ${slug}`, SLUG_TAKEN_HINT);
    case "name_taken":
      return itemError("name_taken", "another service has that name", SERVICE_NAME_TAKEN_HINT, {
        fields: fieldsOf(out.issues, prefix),
      });
    case "changed_since":
      return changedSince("the service", out, `${serviceDetailsCall(slug)} (or get_offer)`);
    case "service_frozen":
      return itemError(
        "service_frozen",
        `${out.fields.join(", ")} cannot change once the service was activated`,
        `create a new service with a new slug: save_services ${asJson({ items: [{ create: { slug: "<new-slug>", "…": "…" } }] })}, copying ${serviceDetailsCall(slug)}'s fields`,
        { fields: out.fields },
      );
    case "service_activated":
      return serviceActivated(slug);
  }
}

const serviceActivated = (slug: string) =>
  itemError(
    "service_activated",
    "an activated service is never deleted",
    `set it inactive: set_service_states ${asJson({ items: [{ slug, to: "inactive" }] })}`,
  );

async function saveService(item: ServiceItem, ctx: ToolContext) {
  const shape = shapeIssues(item, SERVICE_MODES, SERVICE_USAGE);
  if (shape.length > 0) return invalid(shape, `example: save_services ${asJson(SERVICES_EXAMPLE)}`);
  const { create, slug, update, basedOn } = item;
  if (create) {
    const out = await createServiceCommand(ctx.db, create, ctx.actor, ctx.now);
    return "ok" in out ? serviceSaved(out) : serviceRefusal(create.slug, out, ["create"]);
  }
  if (!slug || !update || !basedOn) throw new Error("service item shape not checked");
  const out = await editService(ctx.db, slug, update, basedOn, ctx.actor, ctx.now);
  return "ok" in out ? serviceSaved(out) : serviceRefusal(slug, out, ["update"]);
}

const SERVICES_EXAMPLE = {
  items: [
    {
      create: {
        slug: "soc2-prep",
        name: "SOC 2 prep",
        pitch: "Get audit-ready for SOC 2 in eight weeks.",
        priceNotes: "",
        targetSignals: ["security page", "compliance job posts"],
        disqualifiers: ["already SOC 2 certified"],
        priorityWeight: 1,
        rules: [],
        llmThreshold: 25,
      },
    },
  ],
};

export const saveServices = defineTool({
  name: "save_services",
  title: "Create or edit services",
  description:
    'Create services or edit their fields, up to 10 items. create takes the same field names get_service_details returns: to base a service on another, copy its fields and change slug, name, pitch and what differs. create makes an unactivated service and never re-scores (rescoring: false); don\'t activate it unless the user asks (set_service_states). update sends only the fields to change, with basedOn = the service\'s updatedAt; a field left out is kept, null clears it. After a service\'s first activation its slug, name, pitch, targetSignals and disqualifiers are frozen — to change them, create a new service with a new slug. Rules, threshold, priority and price notes stay editable; a rules or threshold change makes willy re-score in the background (rescoring: true; new fits appear within minutes). Profile links are set on profiles (save_customer_profiles). Retrying is safe. Example: { "items": [{ "create": { "slug": "soc2-prep", "name": "SOC 2 prep", "pitch": "Get audit-ready for SOC 2 in eight weeks.", "priceNotes": "", "targetSignals": ["security page", "compliance job posts"], "disqualifiers": ["already SOC 2 certified"], "priorityWeight": 1, "rules": [], "llmThreshold": 25 } }] }.',
  annotations: OFFER_WRITE,
  input: z.strictObject({
    items: z.array(ServiceItem).min(1).max(10).describe("services to create, or to edit by slug"),
  }),
  example: SERVICES_EXAMPLE,
  async handler({ items }, ctx) {
    const slugOf = (item: ServiceItem) => item.create?.slug ?? item.slug;
    const saved = await eachItem(
      ctx,
      "save_services",
      items,
      (item) => ({ slug: slugOf(item) }),
      (item) => saveService(item, ctx),
    );
    return toolResult({
      items: items.map((item, ref) => ({ ref, slug: slugOf(item), ...saved[ref] })),
    });
  },
});

const StateItem = z.strictObject({
  slug: ServiceSlugSchema.describe("the service's slug, from get_offer with includeInactive: true"),
  to: ServiceStateSchema.describe("the state to set: active, inactive or deleted"),
});

/** A state change as an item reports it. */
function stateOutcome(slug: string, out: ServiceWrite | ServiceDeleted) {
  if ("error" in out) return serviceRefusal(slug, out, []);
  if (out.service === null) {
    const { ok, unchanged, name, state, rescoring } = out;
    return {
      ok,
      ...(name === null ? {} : { name }),
      unchanged,
      existed: !unchanged,
      state,
      rescoring,
    };
  }
  const { ok, name, state, unchanged, rescoring } = serviceSaved(out);
  return { ok, name, state, rescoring, unchanged };
}

export const setServiceStates = defineTool({
  name: "set_service_states",
  title: "Activate, deactivate or delete services",
  description:
    'Set services active, inactive or deleted, up to 10. Activating makes willy re-score leads in the background (rescoring: true) and freezes the service\'s text fields. Only a never-activated service can be deleted; deleting an activated service is refused (service_activated): set it inactive instead. Already in that state, or already deleted, answers unchanged (existed: false when there was nothing to delete: never existed or already deleted). Example: { "items": [{ "slug": "soc2-prep", "to": "active" }] }.',
  annotations: OFFER_WRITE,
  input: z.strictObject({
    items: z.array(StateItem).min(1).max(10).describe("the services and the state to set each to"),
  }),
  example: { items: [{ slug: "soc2-prep", to: "active" }] },
  async handler({ items }, ctx) {
    const saved = await eachItem(
      ctx,
      "set_service_states",
      items,
      (item) => ({ slug: item.slug }),
      async ({ slug, to }) =>
        stateOutcome(slug, await setServiceState(ctx.db, slug, to, ctx.actor, ctx.now)),
    );
    return toolResult({ items: items.map(({ slug }, ref) => ({ ref, slug, ...saved[ref] })) });
  },
});

const profile = CustomerProfileFieldsSchema.shape;

const profileFields = {
  name: profile.name.describe("a name the team knows the profile by; unique"),
  sizeMin: profile.sizeMin.describe("the fewest employees; null for no minimum"),
  sizeMax: profile.sizeMax.describe("the most employees; null for no maximum"),
  regions: profile.regions.describe("ISO 3166 country codes, such as DE"),
  stages: profile.stages.describe("funding or growth stages, such as seed"),
  industries: profile.industries.describe("industries, such as saas"),
  roleKinds: profile.roleKinds.describe("the roles to contact at such a company"),
  titles: profile.titles.describe("job titles to contact, such as cto"),
  pains: profile.pains.describe("problems such a company has"),
  triggers: profile.triggers.describe("events that make it buy now"),
  serviceSlugs: profile.serviceSlugs.describe(
    "the slugs of the services it buys, from get_offer; replaces the links",
  ),
};

const ProfileCreateInput = z.strictObject({
  name: profileFields.name,
  sizeMin: profileFields.sizeMin.default(null),
  sizeMax: profileFields.sizeMax.default(null),
  regions: profileFields.regions.default([]),
  stages: profileFields.stages.default([]),
  industries: profileFields.industries.default([]),
  roleKinds: profileFields.roleKinds.default([]),
  titles: profileFields.titles.default([]),
  pains: profileFields.pains.default([]),
  triggers: profileFields.triggers.default([]),
  serviceSlugs: profileFields.serviceSlugs.default([]),
});

const ProfileUpdateInput = z.strictObject({
  name: profileFields.name.optional(),
  sizeMin: profileFields.sizeMin.optional(),
  sizeMax: profileFields.sizeMax.optional(),
  regions: clearable(profileFields.regions, []),
  stages: clearable(profileFields.stages, []),
  industries: clearable(profileFields.industries, []),
  roleKinds: clearable(profileFields.roleKinds, []),
  titles: clearable(profileFields.titles, []),
  pains: clearable(profileFields.pains, []),
  triggers: clearable(profileFields.triggers, []),
  serviceSlugs: clearable(profileFields.serviceSlugs, []),
});

const ProfileItem = z.strictObject({
  create: ProfileCreateInput.optional().describe("a new profile's fields; send alone"),
  id: z.uuid().optional().describe("the id of the profile to edit or delete, from get_offer"),
  update: ProfileUpdateInput.optional().describe("only the fields to change, with id and basedOn"),
  basedOn: BasedOnInput.optional(),
  delete: z.literal(true).optional().describe("true deletes the profile, with id"),
});
type ProfileItem = z.output<typeof ProfileItem>;

const PROFILE_MODES = [
  { when: "create", needs: ["create"] },
  { when: "delete", needs: ["id", "delete"] },
  { when: "update", needs: ["id", "update", "basedOn"] },
];
const PROFILE_USAGE = "send { create }, { id, update, basedOn } or { id, delete: true }";

const PROFILES_EXAMPLE = {
  items: [
    {
      create: {
        name: "Technical founder, seed",
        roleKinds: ["founder" as const, "technical" as const],
        serviceSlugs: ["pentest"],
      },
    },
  ],
};

/** A profile write as an item reports it. */
function profileOutcome(id: string | undefined, out: ProfileWrite, prefix: string) {
  if ("ok" in out) {
    if (!out.profile) throw new Error("a saved profile has no view");
    const { id: savedId, name, updatedAt } = out.profile;
    return { id: savedId, ok: true as const, name, updatedAt, unchanged: out.unchanged };
  }
  switch (out.error) {
    case "not_found":
      return itemError("not_found", `no customer profile with id ${id}`, PROFILES_HINT);
    case "name_taken":
      return itemError("name_taken", "another customer profile has that name", NAME_TAKEN_HINT);
    case "invalid":
      return invalid(out.issues, `example: save_customer_profiles ${asJson(PROFILES_EXAMPLE)}`, [
        prefix,
      ]);
    case "changed_since":
      return changedSince("the profile", out, `get_offer ${asJson({})}`);
  }
}

async function saveProfile(item: ProfileItem, ctx: ToolContext) {
  const shape = shapeIssues(item, PROFILE_MODES, PROFILE_USAGE);
  if (shape.length > 0) {
    return invalid(shape, `example: save_customer_profiles ${asJson(PROFILES_EXAMPLE)}`);
  }
  const { create, id, update, basedOn } = item;
  if (create) {
    return profileOutcome(
      undefined,
      await createProfile(ctx.db, create, ctx.actor, ctx.now),
      "create",
    );
  }
  if (!id) throw new Error("profile item shape not checked");
  if (item.delete) {
    const { ok, unchanged } = await deleteProfile(ctx.db, id);
    return { id, ok, unchanged, existed: !unchanged, state: "deleted" as const };
  }
  if (!update || !basedOn) throw new Error("profile item shape not checked");
  const out = await editProfile(ctx.db, id, update, basedOn, ctx.actor, ctx.now);
  return profileOutcome(id, out, "update");
}

export const saveCustomerProfiles = defineTool({
  name: "save_customer_profiles",
  title: "Create, edit or delete customer profiles",
  description:
    'Customer profiles describe who buys: company size, regions (country codes), stage, the roles to contact (roleKinds), titles, pains and triggers; serviceSlugs links them to services. Up to 10 items: { create }, { id, update, basedOn } or { id, delete: true }. A field left out is kept, a field sent replaces it, null clears it — serviceSlugs replaces the profile\'s links, so send the full list from get_offer. Retrying is safe; deleting a missing profile answers unchanged. Example: { "items": [{ "create": { "name": "Technical founder, seed", "roleKinds": ["founder", "technical"], "serviceSlugs": ["pentest"] } }] }.',
  annotations: OFFER_WRITE,
  input: z.strictObject({
    items: z
      .array(ProfileItem)
      .min(1)
      .max(10)
      .describe("profiles to create, or to edit or delete by id"),
  }),
  example: PROFILES_EXAMPLE,
  async handler({ items }, ctx) {
    const saved = await eachItem(
      ctx,
      "save_customer_profiles",
      items,
      (item) => ({ profileId: item.id }),
      (item) => saveProfile(item, ctx),
    );
    return toolResult({
      items: items.map(({ id }, ref) => ({ ref, ...(id ? { id } : {}), ...saved[ref] })),
    });
  },
});

const WHO_EXAMPLE = { text: "…", basedOn: "2026-12-03T10:00:00.000Z" };

export const setWhoWeAre = defineTool({
  name: "set_who_we_are",
  title: "Set Who we are",
  description:
    'Replace Who we are, the team\'s description drafts draw on (at most 4 000 characters). Send the updatedAt from get_offer as basedOn (null for the first write); if someone changed it since, you get changed_since with who and when — re-read and reapply. Same text again answers unchanged. Example: { "text": "…", "basedOn": "2026-12-03T10:00:00.000Z" }.',
  annotations: OFFER_WRITE,
  input: z.strictObject({
    text: WhoWeAreTextSchema.describe("the whole new text; it replaces the stored one"),
    basedOn: BasedOnInput.nullable().describe(
      "Who we are's updatedAt from get_offer; null for the first write",
    ),
  }),
  example: WHO_EXAMPLE,
  async handler({ text, basedOn }, ctx) {
    const out = await saveWhoWeAre(ctx.db, text, basedOn, ctx.actor, ctx.now);
    if ("ok" in out) {
      return toolResult({ ok: true, updatedAt: out.view.updatedAt, unchanged: out.unchanged });
    }
    const refusal =
      out.error === "changed_since"
        ? changedSince("Who we are", out, `get_offer ${asJson({})}`)
        : invalid(out.issues, `example: set_who_we_are ${asJson(WHO_EXAMPLE)}`);
    const { ok: _, error, message, hint, ...extra } = refusal;
    return toolError(error, message, hint, extra);
  },
});
