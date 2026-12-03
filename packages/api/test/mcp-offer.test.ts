import { beforeEach, describe, expect, test } from "bun:test";
import {
  type CustomerProfileFields,
  DEFAULT_FILTERS,
  EnrichStepSchema,
  ServiceCreateSchema,
  SignalTypeSchema,
} from "@willy/shared";
import { RULE_FIELDS } from "@willy/shared/cel";
import type { Db } from "../src/db/client";
import { services, sources } from "../src/db/schema";
import type { Actor } from "../src/offer/actor";
import { createProfile } from "../src/offer/profiles";
import { setWhoWeAre } from "../src/offer/who-we-are";
import { seedSources } from "../src/sources/seed";
import { createMcpToken } from "../src/users/mcp-tokens";
import { ACTIVATED_AT, testApp } from "./helpers";
import { callTool, expectWithinBudget } from "./mcp-helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;

const T0 = new Date("2026-12-03T09:00:00.000Z");

let setup: Setup;
let db: Db;
let token: string;
let web: Actor;

const RULE = {
  id: "uses-aws",
  label: "Runs on AWS",
  kind: "signal" as const,
  filter: 's.type == "hosting" && s.value.provider == "AWS"',
  test: { op: "exists" as const },
  effect: { points: 20 },
};

type ServiceRow = typeof services.$inferInsert;

async function addService(
  slug: string,
  state: "unactivated" | "active" | "inactive",
  values: Partial<ServiceRow> = {},
) {
  const [row] = await db
    .insert(services)
    .values({
      slug,
      name: `Service ${slug}`,
      pitch: `We do ${slug}.`,
      priceNotes: "from 5k",
      targetSignals: ["security page"],
      disqualifiers: ["has a red team"],
      priorityWeight: 0.8,
      rules: [RULE],
      llmThreshold: 30,
      active: state === "active",
      activatedAt: state === "unactivated" ? null : ACTIVATED_AT,
      updatedAt: T0,
      ...values,
    })
    .returning();
  if (!row) throw new Error("service insert failed");
  return row;
}

const PROFILE: CustomerProfileFields = {
  name: "Scaling SaaS",
  sizeMin: 10,
  sizeMax: 200,
  regions: ["DE"],
  stages: ["series a"],
  industries: ["saas"],
  roleKinds: ["founder", "technical"],
  titles: ["cto"],
  pains: ["outages"],
  triggers: ["hiring sres"],
  serviceSlugs: [],
};

beforeEach(async () => {
  setup = await testApp({ now: () => T0 });
  db = setup.db;
  web = { userId: setup.user.id, via: "web" };
  const created = await createMcpToken(db, setup.user.id, "Claude Code", T0);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
});

const call = (name: string, args: Record<string, unknown>) =>
  callTool(setup.anon, token, name, args);

describe("get_offer", () => {
  test("get_offer returns Who we are, active services with pitches and linked profile names, profiles and sources", async () => {
    await addService("pentest", "active", { priorityWeight: 1 });
    await addService("audit", "active", { priorityWeight: 0.5 });
    await addService("soc2-prep", "unactivated");
    await addService("old-thing", "inactive");
    await createProfile(db, { ...PROFILE, serviceSlugs: ["pentest", "soc2-prep"] }, web, T0);
    await setWhoWeAre(db, "We break things so others can't.", null, web, T0);
    const [source] = await db
      .insert(sources)
      .values({ kind: "yc", name: "YC W26", config: {}, filters: DEFAULT_FILTERS, enabled: true })
      .returning();

    const result = await call("get_offer", {});

    expect(result.isError).toBe(false);
    expectWithinBudget(result);
    expect(result.body.whoWeAre).toEqual({
      text: "We break things so others can't.",
      updatedAt: T0.toISOString(),
      updatedBy: setup.user.name,
      updatedVia: "web",
    });
    expect(result.body.services).toEqual([
      {
        slug: "pentest",
        name: "Service pentest",
        pitch: "We do pentest.",
        state: "active",
        priorityWeight: 1,
        profiles: ["Scaling SaaS"],
        updatedAt: T0.toISOString(),
      },
      {
        slug: "audit",
        name: "Service audit",
        pitch: "We do audit.",
        state: "active",
        priorityWeight: 0.5,
        profiles: [],
        updatedAt: T0.toISOString(),
      },
    ]);
    expect(result.body.profiles).toEqual([
      expect.objectContaining({
        id: expect.any(String),
        name: "Scaling SaaS",
        roleKinds: ["founder", "technical"],
        regions: ["DE"],
        services: [
          { slug: "pentest", name: "Service pentest" },
          { slug: "soc2-prep", name: "Service soc2-prep" },
        ],
        updatedAt: T0.toISOString(),
        updatedBy: setup.user.name,
        updatedVia: "web",
      }),
    ]);
    expect(result.body.sources).toEqual([
      { id: source?.id, name: "YC W26", kind: "yc", enabled: true },
    ]);
  });

  test("get_offer lists the Manual source as enabled", async () => {
    await seedSources(db);

    const result = await call("get_offer", {});

    expect(result.isError).toBe(false);
    expect(result.body.sources).toContainEqual(
      expect.objectContaining({ name: "Manual", kind: "manual", enabled: true }),
    );
  });

  test("get_offer with includeInactive lists inactive and unactivated services with their state", async () => {
    await addService("pentest", "active", { priorityWeight: 1 });
    await addService("soc2-prep", "unactivated", { priorityWeight: 0.5 });
    await addService("old-thing", "inactive", { priorityWeight: 0.2 });

    const result = await call("get_offer", { includeInactive: true });

    expect(
      (result.body.services as { slug: string; state: string }[]).map(({ slug, state }) => ({
        slug,
        state,
      })),
    ).toEqual([
      { slug: "pentest", state: "active" },
      { slug: "soc2-prep", state: "unactivated" },
      { slug: "old-thing", state: "inactive" },
    ]);
  });

  test("a get_offer result past 40 000 characters says so in truncated", async () => {
    for (let i = 0; i < 12; i++) {
      await addService(`long-${i}`, "active", { pitch: "p".repeat(4_000) });
    }

    const result = await callTool(setup.anon, token, "get_offer", {});

    expect(result.isError).toBe(false);
    expect(result.body.truncated).toEqual([
      {
        what: "over_budget",
        chars: expect.any(Number),
        budget: 40_000,
        rest: expect.stringContaining("without includeInactive"),
      },
    ]);
  });

  test("get_offer on an empty offer says Who we are is not set", async () => {
    const result = await call("get_offer", {});

    expect(result.isError).toBe(false);
    expect(result.body).toEqual({
      whoWeAre: {
        text: null,
        updatedAt: null,
        updatedBy: null,
        updatedVia: null,
        note: "Who we are is not set",
      },
      services: [],
      profiles: [],
      sources: [],
    });
  });
});

describe("get_service_details", () => {
  test("get_service_details of an activated service lists its frozen and editable fields", async () => {
    await addService("pentest", "active");
    await addService("soc2-prep", "unactivated");
    await createProfile(db, { ...PROFILE, serviceSlugs: ["pentest"] }, web, T0);

    const result = await call("get_service_details", { slugs: ["pentest", "soc2-prep"] });

    expect(result.isError).toBe(false);
    const [active, draft] = result.body.services as Record<string, unknown>[];
    expect(active).toEqual({
      slug: "pentest",
      name: "Service pentest",
      pitch: "We do pentest.",
      priceNotes: "from 5k",
      targetSignals: ["security page"],
      disqualifiers: ["has a red team"],
      priorityWeight: 0.8,
      rules: [RULE],
      llmThreshold: 30,
      state: "active",
      frozenFields: ["slug", "name", "pitch", "targetSignals", "disqualifiers"],
      editableFields: ["priceNotes", "priorityWeight", "rules", "llmThreshold"],
      profiles: [{ id: expect.any(String), name: "Scaling SaaS" }],
      updatedAt: T0.toISOString(),
    });
    expect(draft).toMatchObject({
      slug: "soc2-prep",
      state: "unactivated",
      frozenFields: ["slug"],
      editableFields: [
        "name",
        "pitch",
        "priceNotes",
        "targetSignals",
        "disqualifiers",
        "priorityWeight",
        "rules",
        "llmThreshold",
      ],
      profiles: [],
    });
  });

  test("get_service_details of ten services returns the signal vocabulary once", async () => {
    const slugs = Array.from({ length: 10 }, (_, i) => `service-${i}`);
    for (const slug of slugs) await addService(slug, "active");

    const result = await call("get_service_details", { slugs });

    expect(result.isError).toBe(false);
    expectWithinBudget(result);
    expect((result.body.services as { slug: string }[]).map((s) => s.slug)).toEqual(slugs);
    expect(result.body.signalVocabulary).toEqual({
      signalTypes: SignalTypeSchema.options,
      signalFields: RULE_FIELDS.signal,
      companyFields: RULE_FIELDS.company,
      enrichSteps: EnrichStepSchema.options,
    });
    expect(result.text.match(/"signalVocabulary"/g)).toHaveLength(1);
  });

  test("get_service_details' fields are accepted unchanged by ServiceCreateSchema after a new slug", async () => {
    await addService("pentest", "active");

    const result = await call("get_service_details", { slugs: ["pentest"] });

    const [details] = result.body.services as Record<string, unknown>[];
    const fields = Object.fromEntries(
      Object.keys(ServiceCreateSchema.shape).map((key) => [key, details?.[key]]),
    );
    const based = { ...fields, slug: "pentest-plus" };
    expect(ServiceCreateSchema.strict().parse(based)).toEqual(based as never);
  });

  test("an unknown slug is a per-item not_found pointing to get_offer with includeInactive", async () => {
    await addService("pentest", "active");

    const result = await call("get_service_details", { slugs: ["nope", "pentest"] });

    expect(result.isError).toBe(false);
    const [missing, found] = result.body.services as Record<string, unknown>[];
    expect(missing).toEqual({
      ok: false,
      slug: "nope",
      error: "not_found",
      message: "no service with slug nope",
      hint: 'inactive services: get_offer {"includeInactive":true}',
    });
    expect(found).toMatchObject({ slug: "pentest", state: "active" });
  });

  test("more than 10 slugs is too_many", async () => {
    const slugs = Array.from({ length: 11 }, (_, i) => `service-${i}`);

    const result = await call("get_service_details", { slugs });

    expect(result.isError).toBe(true);
    expect(result.body.error).toBe("too_many");
  });
});
