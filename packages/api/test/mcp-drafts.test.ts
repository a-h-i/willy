import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactRole } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { contacts, drafts, services } from "../src/db/schema";
import { saveDraft } from "../src/drafts/save";
import { getDrafts } from "../src/mcp/tools/drafts";
import type { Actor } from "../src/offer/actor";
import { createMcpToken, type McpActor } from "../src/users/mcp-tokens";
import { countingDb, testApp } from "./helpers";
import {
  callTool,
  expectWithinBudget,
  seedLargeCompany,
  seedOrdinaryLead,
  textOf,
} from "./mcp-helpers";

const NOW = new Date("2026-12-03T09:00:00.000Z");
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
let token: string;
let person: Actor;

beforeEach(async () => {
  setup = await testApp({ now: () => later(60) });
  db = setup.db;
  person = { userId: setup.user.id, via: "web" };
  const created = await createMcpToken(db, setup.user.id, "Claude Code", NOW);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
});

const call = (args: Record<string, unknown>) => callTool(setup.anon, token, "get_drafts", args);

type Version = {
  draftId: string;
  lead: { id: string; name: string; domain: string };
  service: { slug: string; name: string };
  roleKind: ContactRole;
  addressee: { id: string; name: string };
  channels: { email: { subject: string; body: string }; linkedinNote: string };
  emailWords: number;
  author: string;
  via: string;
  model: string | null;
  fit: { score: number; at: string } | null;
  createdAt: string;
  current: boolean;
  outdated: string[];
  truncated?: { what: string; shown: number; total: number; rest: string };
};
type Truncation = {
  what: string;
  shown: number;
  total: number;
  rest: string;
  draftIds?: string[];
  olderDraftIds?: string[];
};

const versions = (body: Record<string, unknown>) => body.drafts as Version[];

/** The current draft id of a slot. */
async function currentId(companyId: string, slug: string, role: ContactRole) {
  const [row] = await db
    .select({ id: drafts.id })
    .from(drafts)
    .innerJoin(services, eq(services.id, drafts.serviceId))
    .where(
      and(
        eq(drafts.companyId, companyId),
        eq(services.slug, slug),
        eq(drafts.roleKind, role),
        isNull(drafts.supersededAt),
      ),
    );
  return row?.id as string;
}

describe("get_drafts", () => {
  test("get_drafts by leadIds returns the current version of each slot best first", async () => {
    const lead = await seedOrdinaryLead(db);

    const result = await call({ leadIds: [lead.domain] });

    expect(result.isError).toBe(false);
    const list = versions(result.body);
    expect(list.map((v) => `${v.service.slug}/${v.roleKind}`)).toEqual([
      "ord-1/founder",
      "ord-1/technical",
      "ord-2/founder",
      "ord-2/technical",
      "ord-3/founder",
      "ord-3/technical",
    ]);
    expect(list.every((v) => v.current)).toBe(true);
    expect(list[0]).toMatchObject({
      lead: { id: lead.companyId, name: `Co ${lead.domain}`, domain: lead.domain },
      service: { slug: "ord-1", name: "Service ord-1" },
      addressee: { name: "Person 00" },
      author: expect.any(String),
      via: "web",
      model: null,
      fit: { score: 85, at: expect.any(String) },
      outdated: [],
    });
    expect(list[0]?.channels.email.body.length).toBe(2_000);
    expect(result.body.truncated).toBeUndefined();
  });

  test("every version carries the word count of its email body, also when the channels are cut to the budget", async () => {
    const lead = await seedOrdinaryLead(db);
    const out = await saveDraft(
      db,
      lead.companyId,
      {
        serviceSlug: "ord-1",
        roleKind: "founder",
        channels: {
          email: { subject: "S", body: "Hi Biff,\n\nwe  looked at\tyour API.\n\nBest,\nWilly" },
        },
      },
      person,
      later(1),
    );
    if (!("ok" in out)) throw new Error("save refused");
    const large = await seedLargeCompany(db);
    const big = await currentId(large.companyId, "large-svc-1", "founder");

    const small = await call({ draftIds: [out.draft.id] });
    const cut = await call({ draftIds: [big] });

    expect(versions(small.body)[0]?.emailWords).toBe(9);
    const [version] = versions(cut.body);
    expect(version?.truncated?.what).toBe("channels");
    expect(version?.emailWords).toBe(textOf("big draft. ", 64_000).trim().split(/\s+/).length);
  });

  test("get_drafts with history lists a slot's versions newest first and caps at 20 with olderDraftIds", async () => {
    const lead = await seedOrdinaryLead(db);
    for (let i = 1; i <= 24; i++) {
      const out = await saveDraft(
        db,
        lead.companyId,
        {
          serviceSlug: "ord-1",
          roleKind: "founder",
          channels: { email: { subject: `Version ${i}`, body: "short" } },
        },
        person,
        later(i),
      );
      if (!("ok" in out)) throw new Error("save refused");
    }
    const current = await currentId(lead.companyId, "ord-1", "founder");
    const all = await db
      .select({ id: drafts.id })
      .from(drafts)
      .innerJoin(services, eq(services.id, drafts.serviceId))
      .where(
        and(
          eq(drafts.companyId, lead.companyId),
          eq(services.slug, "ord-1"),
          eq(drafts.roleKind, "founder"),
        ),
      )
      .orderBy(desc(drafts.seq));

    const result = await call({ draftIds: [current], history: true });

    const list = versions(result.body);
    expect(list.map((v) => v.draftId)).toEqual(all.slice(0, 20).map((r) => r.id));
    expect(list[0]?.current).toBe(true);
    expect(list.slice(1).every((v) => !v.current)).toBe(true);
    expect(list[0]?.channels.email.subject).toBe("Version 24");
    expect(result.body.truncated).toEqual([
      {
        what: "versions",
        shown: 20,
        total: 25,
        rest: "get_drafts with these draftIds and history: true",
        olderDraftIds: [all[20]?.id],
      },
    ]);
  });

  test("get_drafts by draftIds returns those versions with their outdated reasons", async () => {
    const lead = await seedOrdinaryLead(db);
    const a = await currentId(lead.companyId, "ord-2", "technical");
    const b = await currentId(lead.companyId, "ord-1", "founder");
    const [addressee] = await db
      .select({ id: drafts.contactId })
      .from(drafts)
      .where(eq(drafts.id, b));
    await db
      .update(contacts)
      .set({ title: "Chief", updatedAt: later(5) })
      .where(eq(contacts.id, addressee?.id as string));

    const result = await call({ draftIds: [a, b] });

    const list = versions(result.body);
    expect(list.map((v) => [v.draftId, v.service.slug, v.roleKind, v.outdated])).toEqual([
      [a, "ord-2", "technical", []],
      [b, "ord-1", "founder", ["contact_changed"]],
    ]);
  });

  test("an unknown draft id is a not_found item", async () => {
    const lead = await seedOrdinaryLead(db);
    const known = await currentId(lead.companyId, "ord-1", "founder");
    const unknown = "00000000-0000-4000-8000-0000000000ff";

    const result = await call({ draftIds: [unknown, known] });

    expect(versions(result.body).map((v) => v.draftId)).toEqual([known]);
    expect(result.body.notFound).toEqual([
      {
        ok: false,
        draftId: unknown,
        error: "not_found",
        message: `no draft with id ${unknown}`,
        hint: 'draft ids come from get_lead_context: get_lead_context { "leadIds": ["<lead>"] }',
      },
    ]);
  });

  test("get_drafts with both leadIds and draftIds, or neither, is invalid naming both", async () => {
    const lead = await seedOrdinaryLead(db);
    const id = await currentId(lead.companyId, "ord-1", "founder");

    for (const args of [{ leadIds: [lead.domain], draftIds: [id] }, { history: true }]) {
      const result = await call(args);

      expect(result.isError).toBe(true);
      expect(result.body.error).toBe("invalid");
      expect(result.body.message).toContain("leadIds");
      expect(result.body.message).toContain("draftIds");
      expect(result.body.fields).toEqual([
        { field: "leadIds", message: expect.any(String) },
        { field: "draftIds", message: expect.any(String) },
      ]);
      expect(result.body.hint).toContain("get_drafts");
    }
  });

  test("more than 20 draftIds or 5 leadIds is too_many", async () => {
    const ids = Array.from(
      { length: 21 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );

    const many = await call({ draftIds: ids });
    const leads = await call({
      leadIds: ["a.example", "b.example", "c.example", "d.example", "e.example", "f.example"],
    });

    expect(many.body.error).toBe("too_many");
    expect(leads.body.error).toBe("too_many");
  });

  test("get_drafts of the largest company stops before the budget and lists the rest by draftIds", async () => {
    const large = await seedLargeCompany(db);

    const result = await call({ leadIds: [large.domain] });

    expectWithinBudget(result);
    const list = versions(result.body);
    const [cut, left] = result.body.truncated as Truncation[];
    expect(cut?.what).toBe("versions");
    expect(cut?.shown).toBe(list.length);
    expect(cut?.total).toBe(51);
    expect(cut?.draftIds).toHaveLength(20);
    expect(cut?.rest).toBe("get_drafts with these draftIds");
    expect(left).toEqual({
      what: "draftIds",
      shown: 20,
      total: 51 - list.length,
      rest: "get_lead_context lists every slot's draftId",
    });
  });

  test("get_drafts with history on five large leads stays within the budget and says how many ids were left out", async () => {
    const domains = [];
    for (let i = 0; i < 5; i++) domains.push((await seedLargeCompany(db)).domain);

    const result = await call({ leadIds: domains, history: true });

    expectWithinBudget(result);
    const cuts = result.body.truncated as Truncation[];
    expect(cuts.map((t) => t.what)).toEqual(["versions", "draftIds"]);
    const [versionsCut, left] = cuts;
    expect(versionsCut?.rest).toBe("get_drafts with these draftIds and history: true");
    expect([...(versionsCut?.olderDraftIds ?? []), ...(versionsCut?.draftIds ?? [])]).toHaveLength(
      20,
    );
    expect(left).toEqual({
      what: "draftIds",
      shown: 20,
      total: 5 * 51,
      rest: "get_lead_context lists every slot's draftId",
    });
  });

  test("a 64 KB draft in the bundle and in get_drafts keeps the result within 40 000 characters and says so", async () => {
    const large = await seedLargeCompany(db);
    const big = await currentId(large.companyId, "large-svc-1", "founder");

    const bundle = await callTool(setup.anon, token, "get_lead_context", {
      leadIds: [large.domain],
    });
    const drafts64 = await call({ draftIds: [big] });

    expectWithinBudget(bundle);
    const lead = (bundle.body.leads as { slots: { suggested: Record<string, unknown>[] } }[])[0];
    expect(lead?.slots.suggested[0]).toMatchObject({ draftId: big, preview: expect.any(String) });
    expect(lead?.slots.suggested[0]?.channels).toBeUndefined();
    expect((bundle.body.truncated as Truncation[]).map((t) => t.what)).toContain("draft channels");

    expectWithinBudget(drafts64);
    const [version] = versions(drafts64.body);
    expect(version?.draftId).toBe(big);
    expect(version?.channels.email.body).toStartWith(textOf("big draft. ", 1_000));
    expect(version?.truncated).toEqual({
      what: "channels",
      shown: expect.any(Number),
      total: expect.any(Number),
      rest: "open the draft on the Lead page",
    });
    expect(drafts64.text.length).toBeGreaterThan(30_000);
  });

  test("each lead adds the same queries to get_drafts", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await seedOrdinaryLead(db)).companyId);
    const counted = await countingDb();
    const actor: McpActor = {
      userId: setup.user.id,
      userName: "Linda Loman",
      tokenId: "t",
      via: "Claude Code",
    };
    try {
      const count = async (leadIds: string[]) => {
        counted.reset();
        await getDrafts.handler(
          { leadIds, history: true },
          { db: counted.db, actor, now: NOW, logger: silentLogger },
        );
        return counted.count();
      };
      const one = await count(ids.slice(0, 1));
      const two = await count(ids.slice(0, 2));
      const three = await count(ids);

      expect(three - two).toBe(two - one);
    } finally {
      await counted.close();
    }
  });
});
