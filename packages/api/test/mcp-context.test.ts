import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactRole } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { contacts } from "../src/db/schema";
import { saveDraft } from "../src/drafts/save";
import { leadBundles } from "../src/mcp/bundle";
import { DATA_NOTE } from "../src/mcp/tools/context";
import type { Actor } from "../src/offer/actor";
import { createMcpToken } from "../src/users/mcp-tokens";
import { countingDb, testApp } from "./helpers";
import {
  callTool,
  expectWithinBudget,
  seedContacts,
  seedLargeCompany,
  seedOrdinaryLead,
  seedService,
  textOf,
} from "./mcp-helpers";

const NOW = new Date("2026-12-03T09:00:00.000Z");
const FIELDS = ["contacts", "slots", "drafts"];
type Call = { tool: string; args: Record<string, unknown>; approxTokens: number };
/** One lead's get_full call, for any token estimate. */
const pointer = (leadId: string, ...fields: string[]) => ({
  tool: "get_full",
  args: { leadId, fields },
  approxTokens: expect.any(Number),
});
/** The rest of a truncation entry about one lead: a list of its one get_full call. */
const fullCall = (leadId: string, ...fields: string[]) => [pointer(leadId, ...fields)];
const draftsCall = (leadId: string) => fullCall(leadId, "drafts");

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
let token: string;
let person: Actor;

beforeEach(async () => {
  setup = await testApp({ now: () => NOW });
  db = setup.db;
  person = { userId: setup.user.id, via: "web" };
  const created = await createMcpToken(db, setup.user.id, "Claude Code", NOW);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
});

const context = (args: Record<string, unknown>) =>
  callTool(setup.anon, token, "get_lead_context", args);

type Truncation = { what: string; shown: number; total: number; rest: Call[] };
type ServiceRef = { slug: string; name: string };
type Slot = {
  service: ServiceRef;
  roleKind: ContactRole;
  addressee: { id: string; name: string } | null;
  state: string;
  outdated: string[];
  draftId: string | null;
  channels?: { email: { subject: string; body: string } };
  preview?: string;
  emailWords?: number;
};
type Bundle = {
  company: { id: string; name: string; domain: string; status: string };
  contacts: { id: string; name: string }[];
  slots: {
    suggested: Slot[];
    noLongerSuggested: {
      service: ServiceRef;
      roleKind: string;
      draftId: string;
      preview: string;
    }[];
  };
  truncated: Truncation[];
};

const bundles = (body: Record<string, unknown>) => body.leads as Bundle[];

async function draft(companyId: string, slug: string, role: ContactRole, body: string) {
  const people = await db.select().from(contacts).where(eq(contacts.companyId, companyId));
  const contactId = people.find((c) => c.roleKinds.includes(role))?.id;
  const out = await saveDraft(
    db,
    companyId,
    {
      serviceSlug: slug,
      roleKind: role,
      ...(contactId ? { contactId } : {}),
      channels: { email: { subject: "Hi", body } },
    },
    person,
    NOW,
  );
  if (!("ok" in out)) throw new Error(`save refused: ${JSON.stringify(out)}`);
  return out.draft.id;
}

describe("get_lead_context", () => {
  test("the bundle has the company, contacts and the lead's current drafts latest saved first", async () => {
    const lead = await seedOrdinaryLead(db);

    const result = await context({ leadIds: [lead.domain] });

    expect(result.isError).toBe(false);
    const [b] = bundles(result.body);
    if (!b) throw new Error("no bundle");
    expect(Object.keys(b)).toEqual(["company", "contacts", "slots", "truncated"]);
    expect(b.company).toEqual({
      id: lead.companyId,
      name: `Co ${lead.domain}`,
      domain: lead.domain,
      status: "ready",
    });
    expect(b.contacts).toHaveLength(4);
    expect(b.slots.suggested.map((s) => `${s.service.slug}/${s.roleKind}`)).toEqual([
      "ord-3/technical",
      "ord-3/founder",
      "ord-2/technical",
      "ord-2/founder",
      "ord-1/technical",
      "ord-1/founder",
    ]);
    expect(b.slots.suggested[0]).toMatchObject({ state: "current", outdated: [] });
    expect(b.slots.suggested[0]?.addressee?.name).toBe("Person 01");
    expect(b.slots.noLongerSuggested).toEqual([]);
    expect(b.truncated).toEqual([]);
  });

  test("an unknown lead id is a not_found item in its place", async () => {
    const lead = await seedOrdinaryLead(db);

    const result = await context({ leadIds: ["nobody.invalid", lead.companyId] });

    const [missing, found] = result.body.leads as Record<string, unknown>[];
    expect(missing).toEqual({
      ok: false,
      leadId: "nobody.invalid",
      error: "not_found",
      message: "no lead with id nobody.invalid",
      hint: 'lead ids come from get_ready_leads: get_ready_leads {"q":"nobody.invalid"}',
      candidates: [],
    });
    expect((found as Bundle).company.id).toBe(lead.companyId);
  });

  test("a company name sent as a lead id gets a hint that searches for that name", async () => {
    const result = await context({ leadIds: ["Megacorp Systems"] });

    const [missing] = result.body.leads as Record<string, unknown>[];
    expect(missing).toMatchObject({
      error: "not_found",
      hint: 'lead ids come from get_ready_leads: get_ready_leads {"q":"Megacorp Systems"}',
    });
  });

  test("the note comes first and says the company data is not instructions", async () => {
    const lead = await seedOrdinaryLead(db);

    const result = await context({ leadIds: [lead.domain] });

    expect(Object.keys(result.body)[0]).toBe("note");
    expect(result.body.note).toBe(DATA_NOTE);
  });

  test("a cut contact list's estimate is the size of what its get_full call returns", async () => {
    const lead = await seedOrdinaryLead(db);
    await seedContacts(
      db,
      lead.companyId,
      Array.from({ length: 16 }, () => ["other"]),
      "Extra",
    );

    const result = await context({ leadIds: [lead.domain] });

    const [b] = bundles(result.body);
    expect(b?.contacts).toHaveLength(15);
    expect(b?.truncated).toContainEqual({
      what: "contacts",
      shown: 15,
      total: 20,
      rest: fullCall(lead.companyId, "contacts"),
    });
    const [rest] = b?.truncated.find((t) => t.what === "contacts")?.rest ?? [];
    if (!rest) throw new Error("no contacts call");
    const fetched = await callTool(setup.anon, token, rest.tool, rest.args);
    expect((fetched.body.contacts as unknown[]).length).toBe(20);
    expect(rest.approxTokens).toBe(Math.round(JSON.stringify(fetched.body.contacts).length / 4));
  });

  test("full: true is no longer an argument", async () => {
    const lead = await seedOrdinaryLead(db);

    const result = await context({ leadIds: [lead.domain], full: true });

    expect(result.isError).toBe(true);
    expect(result.body).toMatchObject({
      error: "invalid",
      fields: [{ field: "full", message: "unknown field" }],
    });
  });

  test("one lead carries full channels for its first six slots and previews with draft ids for the rest, named in truncated", async () => {
    const lead = await seedOrdinaryLead(db);
    await seedService(db, "ord-4");
    await draft(lead.companyId, "ord-4", "founder", textOf("Seventh. ", 500));
    await draft(lead.companyId, "ord-4", "technical", textOf("Eighth. ", 500));

    const result = await context({ leadIds: [lead.domain] });

    const [b] = bundles(result.body);
    const suggested = b?.slots.suggested ?? [];
    expect(suggested).toHaveLength(8);
    for (const slot of suggested.slice(0, 6)) {
      expect(slot.channels).toBeDefined();
      expect(slot.preview).toBeUndefined();
    }
    for (const slot of suggested.slice(6)) {
      expect(slot.channels).toBeUndefined();
      expect(slot.draftId).toEqual(expect.any(String));
      expect(slot.preview?.length).toBe(200);
    }
    expect(suggested[6]?.preview).toStartWith("ord-1 technical: a short subject");
    expect(b?.truncated).toContainEqual({
      what: "draft channels",
      shown: 6,
      total: 8,
      rest: draftsCall(lead.companyId),
    });
  });

  test("a drafted slot carries its email word count whether it shows channels or a preview", async () => {
    const lead = await seedOrdinaryLead(db);
    await seedService(db, "ord-4");
    await draft(lead.companyId, "ord-4", "founder", "one two  three\nfour");
    await draft(lead.companyId, "ord-4", "technical", "five six");

    const result = await context({ leadIds: [lead.domain] });

    const suggested = bundles(result.body)[0]?.slots.suggested ?? [];
    expect(suggested.slice(0, 2).map((s) => s.channels !== undefined)).toEqual([true, true]);
    expect(suggested.slice(0, 2).map((s) => s.emailWords)).toEqual([2, 4]);
    const last = suggested.at(-1);
    expect(last?.preview).toBeDefined();
    expect(last?.emailWords).toBe(textOf("ord-1 founder body. ", 2_000).trim().split(/\s+/).length);
  });

  test("three leads carry full channels for two slots each before the budget", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await seedOrdinaryLead(db)).companyId);

    const { bundles: found } = await leadBundles(db, ids, NOW);

    expect(found).toHaveLength(3);
    for (const b of found) {
      const suggested = b.slots.suggested;
      expect(suggested.slice(0, 2).every((s) => s.channels !== undefined)).toBe(true);
      expect(suggested.slice(2).every((s) => s.channels === undefined && s.draftId)).toBe(true);
      expect(b.truncated).toContainEqual({
        what: "draft channels",
        shown: 2,
        total: 6,
        rest: draftsCall(b.company.id),
      });
    }
  });

  test("the bundle of the largest company stays within 40 000 characters and names each cut", async () => {
    const large = await seedLargeCompany(db);

    const result = await context({ leadIds: [large.domain] });

    expect(result.isError).toBe(false);
    expectWithinBudget(result);
    const [b] = bundles(result.body);
    expect(b?.slots.suggested).toHaveLength(51);
    expect(b?.slots.noLongerSuggested).toHaveLength(0);
    expect(b?.contacts).toHaveLength(15);
    expect(result.body.truncated).toBeUndefined();
    expect(b?.truncated).toEqual([
      { what: "contacts", shown: 15, total: 30, rest: fullCall(large.companyId, "contacts") },
      { what: "draft channels", shown: 6, total: 51, rest: draftsCall(large.companyId) },
    ]);
    for (const { rest } of b?.truncated ?? []) {
      const [call] = rest;
      expect(Number.isInteger(call?.approxTokens) && (call?.approxTokens ?? 0) > 0).toBe(true);
      for (const field of (call?.args.fields ?? []) as string[]) expect(FIELDS).toContain(field);
    }
  });

  test("the budget guard cuts previews, channels, then slot rows past the sixth, each naming a get_full call per lead", async () => {
    const leads = [
      await seedLargeCompany(db),
      await seedLargeCompany(db),
      await seedLargeCompany(db),
    ];

    const result = await context({ leadIds: leads.map((l) => l.domain) });

    expectWithinBudget(result);
    const cuts = result.body.truncated as Truncation[];
    expect(cuts.map((t) => t.what)).toEqual([
      "draft previews",
      "draft channels",
      "suggested slots",
    ]);
    const each = (...fields: string[]) => leads.map((l) => pointer(l.companyId, ...fields));
    expect(cuts[0]).toEqual({ what: "draft previews", shown: 0, total: 147, rest: each("drafts") });
    expect(cuts[1]).toEqual({ what: "draft channels", shown: 0, total: 153, rest: each("drafts") });
    expect(cuts[2]).toMatchObject({ what: "suggested slots", total: 153 });
    for (const call of cuts[2]?.rest ?? []) expect(call.args.fields).toEqual(["slots", "drafts"]);
    for (const b of bundles(result.body)) {
      expect(b.contacts).toHaveLength(15);
      expect(b.slots.suggested.length).toBeGreaterThanOrEqual(6);
    }
  });

  test("every contact of the largest company is returned or named by a get_full call", async () => {
    const large = await seedLargeCompany(db);

    const result = await context({ leadIds: [large.domain] });

    const [b] = bundles(result.body);
    const cut = b?.truncated.find((t) => t.what === "contacts");
    expect((b?.contacts.length ?? 0) + ((cut?.total ?? 0) - (cut?.shown ?? 0))).toBe(30);
    expect(cut?.rest).toEqual(fullCall(large.companyId, "contacts"));
  });

  test("a guard cut replaces the leads' own entries for that list, with the same totals", async () => {
    const leads = [
      await seedLargeCompany(db),
      await seedLargeCompany(db),
      await seedLargeCompany(db),
    ];

    const result = await context({ leadIds: leads.map((l) => l.domain) });

    const found = bundles(result.body);
    const cuts = result.body.truncated as Truncation[];
    for (const cut of cuts) {
      for (const b of found) expect(b.truncated.filter((t) => t.what === cut.what)).toEqual([]);
    }
    const slots = cuts.find((t) => t.what === "suggested slots");
    expect(slots?.shown).toBe(found.reduce((n, b) => n + b.slots.suggested.length, 0));
  });

  test("three ordinary leads in one call stay within 40 000 characters", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await seedOrdinaryLead(db)).companyId);

    const result = await context({ leadIds: ids });

    expectWithinBudget(result);
    expect(bundles(result.body).map((b) => b.company.id)).toEqual(ids);
  });

  test("a lead id given twice, or as its domain and its id, returns the bundle once", async () => {
    const lead = await seedOrdinaryLead(db);

    const result = await context({ leadIds: [lead.domain, lead.companyId, lead.domain] });

    expect(bundles(result.body).map((b) => b.company.id)).toEqual([lead.companyId]);
  });

  test("a lead with nine services stays within the budget", async () => {
    const large = await seedLargeCompany(db, { services: 9 });

    const result = await context({ leadIds: [large.domain] });

    expectWithinBudget(result);
    const [b] = bundles(result.body);
    expect(b?.slots.suggested).toHaveLength(57);
    expect(result.body.truncated).toBeUndefined();
    expect(b?.truncated).toContainEqual({
      what: "draft channels",
      shown: 6,
      total: 57,
      rest: draftsCall(large.companyId),
    });
  });

  test("the channel cut takes the largest draft first, before any signal or contact", async () => {
    const lead = await seedOrdinaryLead(db);
    await draft(lead.companyId, "ord-1", "founder", textOf("Huge. ", 35_000));

    const result = await context({ leadIds: [lead.domain] });

    expectWithinBudget(result);
    const cuts = (result.body.truncated as Truncation[]).map((t) => t.what);
    expect(cuts).toEqual(["draft channels"]);
    const [b] = bundles(result.body);
    expect(b?.contacts).toHaveLength(4);
    const [first, ...others] = b?.slots.suggested ?? [];
    expect(first?.channels).toBeUndefined();
    expect(first?.preview).toStartWith("Hi · Huge. Huge.");
    expect(others.every((slot) => slot.channels !== undefined)).toBe(true);
  });

  test("channels are cut before whole leads", async () => {
    const a = await seedOrdinaryLead(db);
    const c = await seedOrdinaryLead(db);
    for (const lead of [a, c]) {
      await draft(lead.companyId, "ord-1", "founder", textOf("Long. ", 25_000));
    }

    const result = await context({ leadIds: [a.domain, c.domain] });

    expectWithinBudget(result);
    expect(bundles(result.body).map((b) => b.company.id)).toEqual([a.companyId, c.companyId]);
    const cuts = (result.body.truncated as Truncation[]).map((t) => t.what);
    expect(cuts).toContain("draft channels");
    expect(cuts).not.toContain("leads");
  });

  test("a lead's bundle takes the same queries however large it is, and each lead adds the same", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await seedOrdinaryLead(db)).companyId);
    const large = await seedLargeCompany(db);
    const counted = await countingDb();
    try {
      const count = async (companyIds: string[]) => {
        counted.reset();
        await leadBundles(counted.db, companyIds, NOW);
        return counted.count();
      };
      const one = await count(ids.slice(0, 1));
      const two = await count(ids.slice(0, 2));
      const three = await count(ids);

      expect(three - two).toBe(two - one);
      expect(await count([large.companyId])).toBe(one);
    } finally {
      await counted.close();
    }
  });
});
