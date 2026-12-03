import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  customerProfileServices,
  customerProfiles,
  industryAnchors,
  services,
} from "../src/db/schema";
import type { Actor } from "../src/offer/actor";
import { editService } from "../src/services/commands";
import { createMcpToken } from "../src/users/mcp-tokens";
import { ACTIVATED_AT, testApp } from "./helpers";
import { callTool, expectWithinBudget } from "./mcp-helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;

const T0 = new Date("2026-12-03T09:00:00.000Z");
const T1 = new Date("2026-12-03T09:05:00.000Z");
const T2 = new Date("2026-12-03T09:10:00.000Z");
const TOKEN_NAME = "Claude Code";
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";

let setup: Setup;
let db: Db;
let token: string;
let web: Actor;
let clock: Date;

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

const storedService = async (slug: string) =>
  (await db.select().from(services).where(eq(services.slug, slug)))[0];

beforeEach(async () => {
  clock = T1;
  setup = await testApp({ now: () => clock });
  db = setup.db;
  web = { userId: setup.user.id, via: "web" };
  const created = await createMcpToken(db, setup.user.id, TOKEN_NAME, T0);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
});

const call = (name: string, args: Record<string, unknown>) =>
  callTool(setup.anon, token, name, args);

type Item = Record<string, unknown>;
const itemsOf = (body: Record<string, unknown>) => body.items as Item[];

describe("save_services", () => {
  test("create from get_service_details' fields with a new slug makes an unactivated service and nothing re-scores", async () => {
    await addService("pentest", "active");
    const details = await call("get_service_details", { slugs: ["pentest"] });
    const [base] = details.body.services as Item[];
    const fields = {
      slug: "pentest-lite",
      name: "Pentest lite",
      pitch: "A one-week pentest.",
      priceNotes: base?.priceNotes,
      targetSignals: base?.targetSignals,
      disqualifiers: base?.disqualifiers,
      priorityWeight: base?.priorityWeight,
      rules: base?.rules,
      llmThreshold: base?.llmThreshold,
    };

    const result = await call("save_services", { items: [{ create: fields }] });

    expect(result.isError).toBe(false);
    expectWithinBudget(result);
    expect(itemsOf(result.body)).toEqual([
      {
        ref: 0,
        slug: "pentest-lite",
        ok: true,
        name: "Pentest lite",
        state: "unactivated",
        updatedAt: T1.toISOString(),
        unchanged: false,
        rescoring: false,
      },
    ]);
    const row = await storedService("pentest-lite");
    expect(row).toMatchObject({
      active: false,
      activatedAt: null,
      rules: [RULE],
      llmThreshold: 30,
      updatedVia: TOKEN_NAME,
    });
    expect(row?.rulesUpdatedAt.toISOString()).toBe(T1.toISOString());
  });

  test("an unknown key inside a rule refuses the call naming it", async () => {
    await addService("pentest", "unactivated");
    const create = {
      slug: "pentest-two",
      name: "Pentest two",
      pitch: "",
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      priorityWeight: 1,
      rules: [{ ...RULE, when: "always" }],
    };

    const created = await call("save_services", { items: [{ create }] });
    const updated = await call("save_services", {
      items: [
        {
          slug: "pentest",
          update: { rules: [{ ...RULE, test: { op: "exists", n: 3 } }] },
          basedOn: T0.toISOString(),
        },
      ],
    });

    expect(created.isError).toBe(true);
    expect(created.body).toMatchObject({
      error: "invalid",
      fields: [{ field: "items[0].create.rules[0].when", message: "unknown field" }],
    });
    expect(updated.isError).toBe(true);
    expect(updated.body).toMatchObject({
      error: "invalid",
      fields: [{ field: "items[0].update.rules[0].test.n", message: "unknown field" }],
    });
    expect(await storedService("pentest-two")).toBeUndefined();
  });

  test("null clears a service's price notes, lists and rules", async () => {
    await addService("pentest", "unactivated");

    const result = await call("save_services", {
      items: [
        {
          slug: "pentest",
          update: { priceNotes: null, targetSignals: null, disqualifiers: null, rules: null },
          basedOn: T0.toISOString(),
        },
      ],
    });

    expect(itemsOf(result.body)[0]).toMatchObject({ ok: true, unchanged: false, rescoring: true });
    expect(await storedService("pentest")).toMatchObject({
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      rules: [],
    });
  });

  test("changing the pitch of an active service is service_frozen with the hint to create a new service", async () => {
    await addService("pentest", "active");

    const result = await call("save_services", {
      items: [{ slug: "pentest", update: { pitch: "Something new." }, basedOn: T0.toISOString() }],
    });

    expect(result.isError).toBe(false);
    const [item] = itemsOf(result.body);
    expect(item).toMatchObject({
      ref: 0,
      slug: "pentest",
      ok: false,
      error: "service_frozen",
      fields: ["pitch"],
    });
    expect(item?.hint).toContain(
      'create a new service with a new slug: save_services {"items":[{"create":',
    );
    expect((await storedService("pentest"))?.pitch).toBe("We do pentest.");
  });

  test("a rules edit reports rescoring", async () => {
    await addService("pentest", "active");

    const result = await call("save_services", {
      items: [
        { slug: "pentest", update: { llmThreshold: 40, rules: [] }, basedOn: T0.toISOString() },
      ],
    });

    expect(itemsOf(result.body)).toEqual([
      {
        ref: 0,
        slug: "pentest",
        ok: true,
        name: "Service pentest",
        state: "active",
        updatedAt: T1.toISOString(),
        unchanged: false,
        rescoring: true,
      },
    ]);
    expect(await storedService("pentest")).toMatchObject({ llmThreshold: 40, rules: [] });
  });

  test("a price notes edit saves without rescoring", async () => {
    await addService("pentest", "active");

    const result = await call("save_services", {
      items: [{ slug: "pentest", update: { priceNotes: "from 6k" }, basedOn: T0.toISOString() }],
    });

    expect(itemsOf(result.body)[0]).toMatchObject({ ok: true, unchanged: false, rescoring: false });
  });

  test("an update based on an old stamp is changed_since naming who and via, with an example", async () => {
    await addService("pentest", "active");
    await editService(db, "pentest", { priceNotes: "from 7k" }, T0.toISOString(), web, T1);
    clock = T2;

    const result = await call("save_services", {
      items: [{ slug: "pentest", update: { priceNotes: "from 9k" }, basedOn: T0.toISOString() }],
    });

    const [item] = itemsOf(result.body);
    expect(item).toMatchObject({
      ref: 0,
      slug: "pentest",
      ok: false,
      error: "changed_since",
      by: { id: setup.user.id, name: setup.user.name },
      at: T1.toISOString(),
      via: "web",
    });
    expect(item?.hint).toBe(
      `changed by ${setup.user.name} at ${T1.toISOString()} via web; re-read with get_service_details {"slugs":["pentest"]} (or get_offer) and reapply with the new updatedAt as basedOn`,
    );
    expect((await storedService("pentest"))?.priceNotes).toBe("from 7k");
  });

  test("a rule the CEL compiler rejects is invalid with its message and the signal keys hint", async () => {
    await addService("pentest", "unactivated");

    const result = await call("save_services", {
      items: [
        {
          slug: "pentest",
          update: { rules: [{ ...RULE, filter: "s.type ==" }] },
          basedOn: T0.toISOString(),
        },
      ],
    });

    const [item] = itemsOf(result.body);
    expect(item).toMatchObject({ ref: 0, slug: "pentest", ok: false, error: "invalid" });
    expect(((item?.fields ?? []) as Item[])[0]?.field).toBe("update.rules.0.filter");
    expect(item?.hint).toBe('signal keys: get_service_details {"slugs":["pentest"]}');
  });

  test("an MCP service save naming an unknown key is refused", async () => {
    await addService("pentest", "unactivated");
    await db.insert(industryAnchors).values({
      key: "mining",
      label: "Mining",
      description: "Mines and quarries",
      createdAt: T0,
      updatedAt: T0,
      archivedAt: T0,
    });
    const rule = {
      id: "mining",
      label: "Mines",
      kind: "fact" as const,
      expr: '"mining" in company.industries',
      effect: { points: 10 },
    };

    const result = await call("save_services", {
      items: [{ slug: "pentest", update: { rules: [rule] }, basedOn: T0.toISOString() }],
    });

    const [item] = itemsOf(result.body);
    expect(item).toMatchObject({ ref: 0, slug: "pentest", ok: false, error: "invalid" });
    expect((item?.fields ?? []) as Item[]).toEqual([
      expect.objectContaining({
        field: "update.rules.0.expr",
        message: 'unknown industry "mining"',
      }),
    ]);
    expect((await storedService("pentest"))?.rules).toEqual([RULE]);
  });

  test("creating or renaming to a name another service has is name_taken under name with a hint to choose another", async () => {
    await addService("pentest", "unactivated", { name: "Phishing simulation" });
    await addService("other", "unactivated", { name: "Other" });
    const created = {
      slug: "phishing-copy",
      name: "phishing simulation",
      pitch: "",
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      priorityWeight: 1,
    };

    const result = await call("save_services", {
      items: [
        { create: created },
        { slug: "other", update: { name: "Phishing Simulation" }, basedOn: T0.toISOString() },
      ],
    });

    const [create, rename] = itemsOf(result.body);
    for (const [item, field] of [
      [create, "create.name"],
      [rename, "update.name"],
    ] as const) {
      expect(item).toMatchObject({
        ok: false,
        error: "name_taken",
        fields: [expect.objectContaining({ field })],
      });
      expect(String(item?.hint)).toContain("choose another name");
    }
    expect(await storedService("phishing-copy")).toBeUndefined();
    expect((await storedService("other"))?.name).toBe("Other");
  });

  test("a create on a taken slug with other fields is slug_taken; an unknown slug is not_found", async () => {
    await addService("pentest", "unactivated");

    const result = await call("save_services", {
      items: [
        {
          create: {
            slug: "pentest",
            name: "Other",
            pitch: "",
            priceNotes: "",
            targetSignals: [],
            disqualifiers: [],
            priorityWeight: 1,
          },
        },
        { slug: "nope", update: { priceNotes: "x" }, basedOn: T0.toISOString() },
      ],
    });

    const [taken, missing] = itemsOf(result.body);
    expect(taken).toMatchObject({
      ref: 0,
      slug: "pentest",
      ok: false,
      error: "slug_taken",
      hint: 'choose another slug, or update the existing service: save_services {"items":[{"slug":"<slug>","update":{"pitch":"…"},"basedOn":"…"}]}',
    });
    expect(missing).toMatchObject({
      ref: 1,
      slug: "nope",
      ok: false,
      error: "not_found",
      hint: 'inactive services: get_offer {"includeInactive":true}',
    });
  });

  test("an item with both create and slug, or an update without basedOn, is invalid alone", async () => {
    await addService("pentest", "unactivated");

    const result = await call("save_services", {
      items: [
        { slug: "pentest", update: { priceNotes: "x" } },
        {
          slug: "pentest",
          create: {
            slug: "pentest-two",
            name: "Pentest two",
            pitch: "",
            priceNotes: "",
            targetSignals: [],
            disqualifiers: [],
            priorityWeight: 1,
          },
        },
        { slug: "pentest", update: { priceNotes: "from 6k" }, basedOn: T0.toISOString() },
      ],
    });

    const [noStamp, both, saved] = itemsOf(result.body);
    expect(noStamp).toMatchObject({ ref: 0, ok: false, error: "invalid" });
    expect(((noStamp?.fields ?? []) as Item[]).map((f) => f.field)).toEqual(["basedOn"]);
    expect(both).toMatchObject({ ref: 1, slug: "pentest-two", ok: false, error: "invalid" });
    expect(((both?.fields ?? []) as Item[]).map((f) => f.field)).toEqual(["slug"]);
    expect(saved).toMatchObject({ ref: 2, ok: true, unchanged: false });
  });
});

describe("set_service_states", () => {
  test("activating a service through set_service_states reports rescoring and records the token as via", async () => {
    await addService("pentest", "unactivated");

    const result = await call("set_service_states", {
      items: [{ slug: "pentest", to: "active" }],
    });

    expect(result.isError).toBe(false);
    expect(itemsOf(result.body)).toEqual([
      {
        ref: 0,
        slug: "pentest",
        ok: true,
        name: "Service pentest",
        state: "active",
        rescoring: true,
        unchanged: false,
      },
    ]);
    expect(await storedService("pentest")).toMatchObject({
      active: true,
      updatedBy: setup.user.id,
      updatedVia: TOKEN_NAME,
    });
    expect((await storedService("pentest"))?.activatedAt?.toISOString()).toBe(T1.toISOString());
  });

  test('deleting an activated service is service_activated with "set it inactive"', async () => {
    await addService("pentest", "inactive");

    const result = await call("set_service_states", {
      items: [{ slug: "pentest", to: "deleted" }],
    });

    expect(itemsOf(result.body)).toEqual([
      {
        ref: 0,
        slug: "pentest",
        ok: false,
        error: "service_activated",
        message: "an activated service is never deleted",
        hint: 'set it inactive: set_service_states {"items":[{"slug":"pentest","to":"inactive"}]}',
      },
    ]);
    expect(await storedService("pentest")).toBeDefined();
  });

  test("deleting a slug that never existed says existed false", async () => {
    await addService("draft-service", "unactivated");

    const result = await call("set_service_states", {
      items: [
        { slug: "never-was", to: "deleted" },
        { slug: "draft-service", to: "deleted" },
      ],
    });

    expect(itemsOf(result.body)).toEqual([
      {
        ref: 0,
        slug: "never-was",
        ok: true,
        unchanged: true,
        existed: false,
        state: "deleted",
        rescoring: false,
      },
      {
        ref: 1,
        slug: "draft-service",
        ok: true,
        name: "Service draft-service",
        unchanged: false,
        existed: true,
        state: "deleted",
        rescoring: false,
      },
    ]);
    expect(await storedService("draft-service")).toBeUndefined();
  });

  test("activating or deactivating an unknown slug is not_found", async () => {
    const result = await call("set_service_states", {
      items: [{ slug: "never-was", to: "inactive" }],
    });

    expect(itemsOf(result.body)[0]).toMatchObject({
      ref: 0,
      slug: "never-was",
      ok: false,
      error: "not_found",
      hint: 'inactive services: get_offer {"includeInactive":true}',
    });
  });
});

const linkedSlugs = async (profileId: string) =>
  (
    await db
      .select({ slug: services.slug })
      .from(customerProfileServices)
      .innerJoin(services, eq(services.id, customerProfileServices.serviceId))
      .where(eq(customerProfileServices.profileId, profileId))
      .orderBy(services.slug)
  ).map((r) => r.slug);

describe("save_customer_profiles", () => {
  test("a profile created with serviceSlugs links them and an update with one slug replaces the links", async () => {
    await addService("pentest", "active");
    await addService("audit", "active");

    const created = await call("save_customer_profiles", {
      items: [
        {
          create: {
            name: "Technical founder, seed",
            roleKinds: ["founder", "technical"],
            serviceSlugs: ["pentest", "audit"],
          },
        },
      ],
    });

    expect(created.isError).toBe(false);
    const [item] = itemsOf(created.body);
    expect(item).toEqual({
      ref: 0,
      id: expect.any(String),
      ok: true,
      name: "Technical founder, seed",
      updatedAt: T1.toISOString(),
      unchanged: false,
    });
    const id = item?.id as string;
    expect(await linkedSlugs(id)).toEqual(["audit", "pentest"]);
    const [row] = await db.select().from(customerProfiles).where(eq(customerProfiles.id, id));
    expect(row).toMatchObject({ sizeMin: null, regions: [], updatedVia: TOKEN_NAME });

    clock = T2;
    const updated = await call("save_customer_profiles", {
      items: [{ id, update: { serviceSlugs: ["audit"] }, basedOn: T1.toISOString() }],
    });

    expect(itemsOf(updated.body)).toEqual([
      {
        ref: 0,
        id,
        ok: true,
        name: "Technical founder, seed",
        updatedAt: T2.toISOString(),
        unchanged: false,
      },
    ]);
    expect(await linkedSlugs(id)).toEqual(["audit"]);
  });

  test("null clears a profile's lists, sizes and links", async () => {
    await addService("pentest", "active");
    const created = await call("save_customer_profiles", {
      items: [
        {
          create: {
            name: "Seed SaaS",
            sizeMin: 5,
            regions: ["DE"],
            titles: ["cto"],
            serviceSlugs: ["pentest"],
          },
        },
      ],
    });
    const id = itemsOf(created.body)[0]?.id as string;
    clock = T2;

    const result = await call("save_customer_profiles", {
      items: [
        {
          id,
          update: { sizeMin: null, regions: null, titles: null, serviceSlugs: null },
          basedOn: T1.toISOString(),
        },
      ],
    });

    expect(itemsOf(result.body)[0]).toMatchObject({ ok: true, unchanged: false });
    const [row] = await db.select().from(customerProfiles).where(eq(customerProfiles.id, id));
    expect(row).toMatchObject({ sizeMin: null, regions: [], titles: [] });
    expect(await linkedSlugs(id)).toEqual([]);
  });

  test("a profile delete removes it; an unknown id deleted says existed false, edited is not_found", async () => {
    const created = await call("save_customer_profiles", {
      items: [{ create: { name: "Seed SaaS" } }],
    });
    const id = itemsOf(created.body)[0]?.id as string;

    const result = await call("save_customer_profiles", {
      items: [
        { id, delete: true },
        { id: UNKNOWN_ID, delete: true },
        { id: UNKNOWN_ID, update: { name: "x" }, basedOn: T1.toISOString() },
      ],
    });

    expect(itemsOf(result.body)).toEqual([
      { ref: 0, id, ok: true, unchanged: false, existed: true, state: "deleted" },
      { ref: 1, id: UNKNOWN_ID, ok: true, unchanged: true, existed: false, state: "deleted" },
      {
        ref: 2,
        id: UNKNOWN_ID,
        ok: false,
        error: "not_found",
        message: `no customer profile with id ${UNKNOWN_ID}`,
        hint: "profile ids are in get_offer {}",
      },
    ]);
  });

  test("an unknown service slug or a taken name is refused for that item only", async () => {
    await call("save_customer_profiles", { items: [{ create: { name: "Seed SaaS" } }] });

    const result = await call("save_customer_profiles", {
      items: [
        { create: { name: "Seed SaaS", titles: ["cto"] } },
        { create: { name: "Other", serviceSlugs: ["nope"] } },
        { create: { name: "Third" } },
      ],
    });

    const [taken, unknown, saved] = itemsOf(result.body);
    expect(taken).toMatchObject({
      ref: 0,
      ok: false,
      error: "name_taken",
      hint: 'choose another name, or update the existing profile: save_customer_profiles {"items":[{"id":"<id>","update":{"titles":["…"]},"basedOn":"…"}]}',
    });
    expect(unknown).toMatchObject({
      ref: 1,
      ok: false,
      error: "invalid",
      fields: [{ field: "create.serviceSlugs", message: "Unknown service: nope" }],
    });
    expect(saved).toMatchObject({ ref: 2, ok: true, name: "Third" });
  });
});

describe("set_who_we_are", () => {
  test("set_who_we_are first write with basedOn null", async () => {
    const result = await call("set_who_we_are", { text: "We break things.", basedOn: null });

    expect(result.isError).toBe(false);
    expect(result.body).toEqual({ ok: true, updatedAt: T1.toISOString(), unchanged: false });
    const offer = await call("get_offer", {});
    expect(offer.body.whoWeAre).toEqual({
      text: "We break things.",
      updatedAt: T1.toISOString(),
      updatedBy: setup.user.name,
      updatedVia: TOKEN_NAME,
    });
  });

  test("a write based on an old stamp is changed_since naming who and via", async () => {
    await call("set_who_we_are", { text: "We break things.", basedOn: null });
    clock = T2;
    await call("set_who_we_are", { text: "We fix things.", basedOn: T1.toISOString() });

    const result = await call("set_who_we_are", {
      text: "We test things.",
      basedOn: T1.toISOString(),
    });

    expect(result.isError).toBe(true);
    expect(result.body).toMatchObject({
      error: "changed_since",
      by: { id: setup.user.id, name: setup.user.name },
      at: T2.toISOString(),
      via: TOKEN_NAME,
      hint: `changed by ${setup.user.name} at ${T2.toISOString()} via ${TOKEN_NAME}; re-read with get_offer {} and reapply with the new updatedAt as basedOn`,
    });
  });

  test("text over 4 000 characters refuses the call", async () => {
    const result = await call("set_who_we_are", { text: "x".repeat(4001), basedOn: null });

    expect(result.isError).toBe(true);
    expect(result.body).toMatchObject({
      error: "invalid",
      fields: [expect.objectContaining({ field: "text" })],
    });
  });
});
