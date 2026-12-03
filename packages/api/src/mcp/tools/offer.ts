import {
  EnrichStepSchema,
  FROZEN_SERVICE_FIELDS,
  type Rule,
  type ServiceCreate,
  ServiceSlugSchema,
  SignalTypeSchema,
} from "@willy/shared";
import { RULE_FIELDS } from "@willy/shared/cel";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { services, sources } from "../../db/schema";
import type { DbOrTx } from "../../jobs/queue";
import { listProfiles } from "../../offer/profiles";
import { getWhoWeAre } from "../../offer/who-we-are";
import { asJson, type ItemError, itemError } from "../items";
import { toolResult } from "../results";
import { defineTool, READ_ONLY } from "../tool";

export type ServiceState = "unactivated" | "active" | "inactive";

/** A service's state: active, never activated, or inactive after an activation. */
export const stateOf = (row: {
  active: boolean;
  activatedAt: Date | string | null;
}): ServiceState => (row.active ? "active" : row.activatedAt === null ? "unactivated" : "inactive");

/** The fields `save_services`' update can change, in create order. */
const PATCHABLE = [
  "name",
  "pitch",
  "priceNotes",
  "targetSignals",
  "disqualifiers",
  "priorityWeight",
  "rules",
  "llmThreshold",
] as const;

const FROZEN_ONCE_ACTIVATED: readonly string[] = FROZEN_SERVICE_FIELDS;

/** The fields frozen and editable in the service's state: the slug never changes, and an activated service keeps its text fields. */
function fieldRules(activatedAt: Date | null) {
  if (activatedAt === null) return { frozenFields: ["slug"], editableFields: [...PATCHABLE] };
  return {
    frozenFields: ["slug", ...FROZEN_SERVICE_FIELDS],
    editableFields: PATCHABLE.filter((f) => !FROZEN_ONCE_ACTIVATED.includes(f)),
  };
}

const linkedProfiles = sql<{ id: string; name: string }[]>`(SELECT COALESCE(
  jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name) ORDER BY p.name), '[]'::jsonb)
  FROM customer_profile_services l JOIN customer_profiles p ON p.id = l.profile_id
  WHERE l.service_id = services.id)`;

const linkedProfileNames = sql<
  string[]
>`(SELECT COALESCE(jsonb_agg(p.name ORDER BY p.name), '[]'::jsonb)
  FROM customer_profile_services l JOIN customer_profiles p ON p.id = l.profile_id
  WHERE l.service_id = services.id)`;

async function serviceList(db: DbOrTx, includeInactive: boolean) {
  const rows = await db
    .select({
      slug: services.slug,
      name: services.name,
      pitch: services.pitch,
      active: services.active,
      activatedAt: services.activatedAt,
      priorityWeight: services.priorityWeight,
      profiles: linkedProfileNames,
      updatedAt: services.updatedAt,
    })
    .from(services)
    .where(includeInactive ? undefined : eq(services.active, true))
    .orderBy(desc(services.priorityWeight), asc(services.name));
  return rows.map(({ active, activatedAt, updatedAt, ...row }) => ({
    slug: row.slug,
    name: row.name,
    pitch: row.pitch,
    state: stateOf({ active, activatedAt }),
    priorityWeight: row.priorityWeight,
    profiles: row.profiles,
    updatedAt: updatedAt.toISOString(),
  }));
}

const sourceList = (db: DbOrTx) =>
  db
    .select({
      id: sources.id,
      name: sources.name,
      kind: sources.kind,
      // The Manual source has no switch: it is always on.
      enabled: sql<boolean>`${sources.enabled} OR ${sources.kind} = 'manual'`,
    })
    .from(sources)
    .orderBy(asc(sources.createdAt), asc(sources.name));

const NO_WHO_WE_ARE = {
  text: null,
  updatedAt: null,
  updatedBy: null,
  updatedVia: null,
  note: "Who we are is not set",
};

export const getOffer = defineTool({
  name: "get_offer",
  title: "Our offer",
  description:
    "Our offer in one read: Who we are (text, when and by whom it last changed), our services (slug, name, pitch, state, priority, linked customer profiles), customer profiles in full, and lead sources (id, name) for get_ready_leads' sources filter. Active services only unless includeInactive: true. Call once per session before drafting. To suggest changes to the offer, ground them in Ready leads and their fits: get_ready_leads shows which services win, get_lead_context shows fits and disqualifiers. An active service's slug, name, pitch, targetSignals and disqualifiers are frozen: rework one as a new service (get_service_details, then save_services create, the web's Duplicate) and set the old one inactive. Each item has updatedAt: send it as basedOn when you edit. Example: { \"includeInactive\": true }.",
  annotations: READ_ONLY,
  input: z.strictObject({
    includeInactive: z
      .boolean()
      .default(false)
      .describe("true also lists inactive and unactivated services, each with its state"),
  }),
  example: { includeInactive: true },
  async handler({ includeInactive }, { db }) {
    const [who, serviceRows, profiles, sourceRows] = await Promise.all([
      getWhoWeAre(db),
      serviceList(db, includeInactive),
      listProfiles(db),
      sourceList(db),
    ]);
    return toolResult({
      whoWeAre: who
        ? {
            text: who.text,
            updatedAt: who.updatedAt,
            updatedBy: who.updatedBy?.name ?? null,
            updatedVia: who.updatedVia,
          }
        : NO_WHO_WE_ARE,
      services: serviceRows,
      profiles: profiles.map((p) => ({ ...p, updatedBy: p.updatedBy?.name ?? null })),
      sources: sourceRows,
    });
  },
});

/** A service as `save_services`' create takes it, plus its state, field rules, linked profiles and stamp. */
type ServiceDetails = ServiceCreate & {
  state: ServiceState;
  frozenFields: string[];
  editableFields: string[];
  profiles: { id: string; name: string }[];
  updatedAt: string;
};

/** What rules may reference: signal types, the fields of a signal and of a company, and the enrich steps a `missing` test names. */
const SIGNAL_VOCABULARY = {
  signalTypes: SignalTypeSchema.options,
  signalFields: RULE_FIELDS.signal,
  companyFields: RULE_FIELDS.company,
  enrichSteps: EnrichStepSchema.options,
};

const SERVICE_NOT_FOUND_HINT = `inactive services: get_offer ${asJson({ includeInactive: true })}`;

export const getServiceDetails = defineTool({
  name: "get_service_details",
  title: "Service details",
  description:
    'The full service for up to 10 slugs: every field under the names save_services\' create takes, rules, threshold, state, which fields are frozen and which are editable in that state, linked profiles and updatedAt; plus, once per call, the signal types and keys rules may use. Use it before save_services, and to base a new service on an existing one. Example: { "slugs": ["pentest"] }.',
  annotations: READ_ONLY,
  input: z.strictObject({
    slugs: z
      .array(ServiceSlugSchema)
      .min(1)
      .max(10)
      .describe("service slugs from get_offer (with includeInactive: true for inactive ones)"),
  }),
  example: { slugs: ["pentest"] },
  async handler({ slugs }, { db }) {
    const rows = await db
      .select({
        slug: services.slug,
        name: services.name,
        pitch: services.pitch,
        priceNotes: services.priceNotes,
        targetSignals: services.targetSignals,
        disqualifiers: services.disqualifiers,
        priorityWeight: services.priorityWeight,
        rules: services.rules,
        llmThreshold: services.llmThreshold,
        active: services.active,
        activatedAt: services.activatedAt,
        profiles: linkedProfiles,
        updatedAt: services.updatedAt,
      })
      .from(services)
      .where(inArray(services.slug, slugs));
    const bySlug = new Map(rows.map((r) => [r.slug, r]));
    const details = slugs.map((slug): ServiceDetails | ItemError => {
      const row = bySlug.get(slug);
      if (!row) {
        return itemError("not_found", `no service with slug ${slug}`, SERVICE_NOT_FOUND_HINT, {
          slug,
        });
      }
      const { active, activatedAt, updatedAt, profiles, rules, ...fields } = row;
      return {
        ...fields,
        rules: rules as Rule[],
        state: stateOf({ active, activatedAt }),
        ...fieldRules(activatedAt),
        profiles,
        updatedAt: updatedAt.toISOString(),
      };
    });
    return toolResult({ services: details, signalVocabulary: SIGNAL_VOCABULARY });
  },
});
