import { beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import { saveContact } from "../src/contacts/save";
import type { Db } from "../src/db/client";
import { companies, contactNameKeys, contacts, leads, services } from "../src/db/schema";
import type { Actor } from "../src/offer/actor";
import { createProfile } from "../src/offer/profiles";
import { setWhoWeAre } from "../src/offer/who-we-are";
import { createMcpToken } from "../src/users/mcp-tokens";
import { ACTIVATED_AT, heldTransaction, lockWaits, testApp } from "./helpers";
import { callTool, type ToolCall } from "./mcp-helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;

const T0 = new Date("2026-12-03T09:00:00.000Z");
const T1 = new Date("2026-12-03T09:05:00.000Z");
const T2 = new Date("2026-12-03T09:10:00.000Z");
const ABOUT = "https://loman.example/about";
const LINKEDIN = "https://www.linkedin.com/in/biff-loman";
const LEAD = "loman.example";

let setup: Setup;
let db: Db;
let token: string;
let web: Actor;
let clock: Date;

/** A reset database with a signed-in user and an MCP token. */
async function fresh() {
  clock = T0;
  setup = await testApp({ now: () => clock });
  db = setup.db;
  web = { userId: setup.user.id, via: "web" };
  const created = await createMcpToken(db, setup.user.id, "Claude Code", T0);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
}

beforeEach(fresh);

const call = (name: string, args: Record<string, unknown>) =>
  callTool(setup.anon, token, name, args);

async function lead() {
  const [row] = await db.insert(companies).values({ domain: LEAD, name: "Loman" }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, status: "new", statusAt: T0 });
  return row.id;
}

async function service(slug: string, state: "unactivated" | "active") {
  await db.insert(services).values({
    slug,
    name: `Service ${slug}`,
    pitch: `We do ${slug}.`,
    llmThreshold: 25,
    active: state === "active",
    activatedAt: state === "active" ? ACTIVATED_AT : null,
    updatedAt: T0,
    rulesUpdatedAt: T0,
  });
}

async function contact(companyId: string, name: string) {
  const [row] = await db
    .insert(contacts)
    .values({
      companyId,
      name,
      nameKey: name.toLowerCase(),
      roleKinds: ["technical"],
      urls: [],
      knownPersonally: true,
      createdAt: T0,
      updatedAt: T0,
    })
    .returning({ id: contacts.id });
  if (!row) throw new Error("contact not created");
  await db
    .insert(contactNameKeys)
    .values({ companyId, nameKey: name.toLowerCase(), contactId: row.id });
  return row.id;
}

const PROFILE = {
  name: "Seed SaaS",
  sizeMin: null,
  sizeMax: null,
  regions: [],
  stages: [],
  industries: [],
  roleKinds: [],
  titles: [],
  pains: [],
  triggers: [],
  serviceSlugs: [],
};

const NEW_SERVICE = {
  slug: "soc2-prep",
  name: "SOC 2 prep",
  pitch: "Get audit-ready for SOC 2 in eight weeks.",
  priceNotes: "",
  targetSignals: ["security page"],
  disqualifiers: ["already SOC 2 certified"],
  priorityWeight: 1,
  rules: [],
  llmThreshold: 25,
};

type Row = {
  mode: string;
  tool: string;
  /** Seeds what the write needs and returns its input and the company whose row it locks, if any. */
  prepare: () => Promise<{ args: Record<string, unknown>; companyId?: string }>;
};

const ROWS: Row[] = [
  {
    mode: "save_drafts",
    tool: "save_drafts",
    async prepare() {
      const companyId = await lead();
      await service("pentest", "active");
      const contactId = await contact(companyId, "Biff Loman");
      const item = {
        leadId: LEAD,
        serviceSlug: "pentest",
        roleKind: "technical",
        contactId,
        channels: { email: { subject: "Hello", body: "Body" } },
      };
      return { args: { items: [item] }, companyId };
    },
  },
  {
    mode: "save_contacts create",
    tool: "save_contacts",
    async prepare() {
      const companyId = await lead();
      return {
        args: { items: [{ leadId: LEAD, name: "Biff Loman", addUrls: [ABOUT] }] },
        companyId,
      };
    },
  },
  {
    mode: "save_contacts addUrls",
    tool: "save_contacts",
    async prepare() {
      const companyId = await lead();
      const contactId = await contact(companyId, "Biff Loman");
      return { args: { items: [{ leadId: LEAD, contactId, addUrls: [LINKEDIN] }] }, companyId };
    },
  },
  {
    mode: "save_contacts removeUrls",
    tool: "save_contacts",
    async prepare() {
      const companyId = await lead();
      const saved = await saveContact(
        db,
        companyId,
        { name: "Biff Loman", addUrls: [ABOUT, LINKEDIN] },
        web,
        T0,
      );
      if (!("ok" in saved)) throw new Error(`contact not saved: ${saved.error}`);
      const contactId = saved.contact.id;
      return { args: { items: [{ leadId: LEAD, contactId, removeUrls: [LINKEDIN] }] }, companyId };
    },
  },
  {
    mode: "set_who_we_are first",
    tool: "set_who_we_are",
    prepare: async () => ({ args: { text: "We break things.", basedOn: null } }),
  },
  {
    mode: "set_who_we_are later",
    tool: "set_who_we_are",
    async prepare() {
      await setWhoWeAre(db, "We break things.", null, web, T0);
      return { args: { text: "We fix things.", basedOn: T0.toISOString() } };
    },
  },
  {
    mode: "save_services create",
    tool: "save_services",
    prepare: async () => ({ args: { items: [{ create: NEW_SERVICE }] } }),
  },
  {
    mode: "save_services update",
    tool: "save_services",
    async prepare() {
      await service("pentest", "active");
      const item = { slug: "pentest", update: { llmThreshold: 40 }, basedOn: T0.toISOString() };
      return { args: { items: [item] } };
    },
  },
  {
    mode: "set_service_states activate",
    tool: "set_service_states",
    async prepare() {
      await service("pentest", "unactivated");
      return { args: { items: [{ slug: "pentest", to: "active" }] } };
    },
  },
  {
    mode: "set_service_states deactivate",
    tool: "set_service_states",
    async prepare() {
      await service("pentest", "active");
      return { args: { items: [{ slug: "pentest", to: "inactive" }] } };
    },
  },
  {
    mode: "set_service_states delete",
    tool: "set_service_states",
    async prepare() {
      await service("pentest", "unactivated");
      return { args: { items: [{ slug: "pentest", to: "deleted" }] } };
    },
  },
  {
    mode: "save_customer_profiles create",
    tool: "save_customer_profiles",
    async prepare() {
      await service("pentest", "active");
      const create = { name: "Seed SaaS", roleKinds: ["founder"], serviceSlugs: ["pentest"] };
      return { args: { items: [{ create }] } };
    },
  },
  {
    mode: "save_customer_profiles update",
    tool: "save_customer_profiles",
    async prepare() {
      await service("pentest", "active");
      const out = await createProfile(db, PROFILE, web, T0);
      if (!("ok" in out) || !out.profile) throw new Error("profile not created");
      const update = { titles: ["cto"], serviceSlugs: ["pentest"] };
      return { args: { items: [{ id: out.profile.id, update, basedOn: T0.toISOString() }] } };
    },
  },
  {
    mode: "save_customer_profiles delete",
    tool: "save_customer_profiles",
    async prepare() {
      const out = await createProfile(db, PROFILE, web, T0);
      if (!("ok" in out) || !out.profile) throw new Error("profile not created");
      return { args: { items: [{ id: out.profile.id, delete: true }] } };
    },
  },
];

/** Row counts and stamps of every table an offer, contact or draft write touches, with the queued jobs and the settings that hold the rank epoch. */
async function snapshot() {
  const [row] = await db.execute(sql`SELECT
    (SELECT jsonb_agg(jsonb_build_array(slug, active, updated_at, activated_at, rules_updated_at) ORDER BY slug) FROM services) AS services,
    (SELECT jsonb_agg(jsonb_build_array(name, updated_at) ORDER BY name) FROM customer_profiles) AS profiles,
    (SELECT count(*)::int FROM customer_profile_services) AS profile_links,
    (SELECT jsonb_agg(jsonb_build_array(key, value) ORDER BY key) FROM settings) AS settings,
    (SELECT jsonb_agg(jsonb_build_array(name, updated_at, jsonb_array_length(urls)) ORDER BY name) FROM contacts) AS contacts,
    (SELECT count(*)::int FROM contact_name_keys) AS contact_name_keys,
    (SELECT jsonb_agg(created_at ORDER BY created_at) FROM drafts) AS drafts,
    (SELECT jsonb_agg(jsonb_build_array(type, idempotency_key, status, payload) ORDER BY type, idempotency_key, payload::text) FROM jobs) AS jobs`);
  return row;
}

/** The call's outcomes: its items, or the one result of a single write. */
const outcomes = (result: ToolCall) =>
  ((result.body.items as Record<string, unknown>[] | undefined) ?? [result.body]).map((o) => ({
    ok: o.ok,
    unchanged: o.unchanged,
  }));

describe("every write tool called twice answers unchanged the second time", () => {
  test.each(ROWS.map((r) => [r.mode, r] as const))("%s", async (_, row) => {
    const { args } = await row.prepare();
    clock = T1;
    const first = await call(row.tool, args);
    expect(first.isError).toBe(false);
    expect(outcomes(first)).toEqual([{ ok: true, unchanged: false }]);
    const once = await snapshot();

    clock = T2;
    const second = await call(row.tool, args);

    expect(second.isError).toBe(false);
    expect(outcomes(second)).toEqual([{ ok: true, unchanged: true }]);
    expect(await snapshot()).toEqual(once);
  });
});

describe("the same write sent twice at once writes once", () => {
  test.each(ROWS.map((r) => [r.mode, r] as const))("%s", async (_, row) => {
    const { args } = await row.prepare();
    clock = T1;
    await call(row.tool, args);
    const once = await snapshot();
    await fresh();
    const { args: again, companyId } = await row.prepare();
    clock = T1;
    const gate = await heldTransaction(db, async (tx) => {
      if (companyId) await lockCompany(tx, companyId);
      await tx.execute(sql`LOCK TABLE services, customer_profiles, settings IN SHARE MODE`);
    });

    let results: ToolCall[];
    try {
      const both = Promise.all([call(row.tool, again), call(row.tool, again)]);
      let settled = false;
      void both.finally(() => {
        settled = true;
      });
      await lockWaits(db, 2, both);
      expect(settled).toBe(false);
      gate.release();
      await gate.done;
      results = await both;
    } finally {
      gate.release();
    }

    const unchanged = results.flatMap(outcomes).map((o) => {
      expect(o.ok).toBe(true);
      return o.unchanged;
    });
    expect(unchanged.toSorted()).toEqual([false, true]);
    expect(await snapshot()).toEqual(once);
  });
});
