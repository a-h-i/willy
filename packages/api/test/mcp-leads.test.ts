import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ContactRole, Factor, LeadStatus } from "@willy/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companySources,
  contacts,
  fits,
  leads,
  ruleResults,
  services,
  sources,
} from "../src/db/schema";
import { saveDraft } from "../src/drafts/save";
import { slotSummaries } from "../src/drafts/summary";
import { listReady } from "../src/leads/lists";
import type { Actor } from "../src/offer/actor";
import { createMcpToken } from "../src/users/mcp-tokens";
import { ACTIVATED, countingDb, insertFit, testApp } from "./helpers";
import { tagCompany } from "./industry-fixtures";
import { callTool, expectWithinBudget } from "./mcp-helpers";

const NOW = new Date("2026-12-03T09:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
let token: string;
let person: Actor;
let seq = 0;

beforeEach(async () => {
  setup = await testApp({ now: () => NOW });
  db = setup.db;
  person = { userId: setup.user.id, via: "web" };
  const created = await createMcpToken(db, setup.user.id, "Claude Code", NOW);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
});

const call = (name: string, args: Record<string, unknown>) =>
  callTool(setup.anon, token, name, args);

const BREAKDOWN: Factor[] = [
  { name: "fit", value: 82, reason: "fits" },
  { name: "priority", value: 1.2, reason: "weight" },
  { name: "region", value: 1, reason: "region" },
  { name: "source", value: 1.1, reason: "source" },
  { name: "freshness", value: 0.9, reason: "fresh" },
];

type LeadSpec = {
  name?: string;
  status?: LeadStatus;
  score?: number;
  topServiceId?: string;
  why?: string;
};

async function lead(domain: string, spec: LeadSpec = {}) {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  await db.insert(companies).values({ id, domain, name: spec.name ?? `Co ${domain}` });
  await db.insert(leads).values({
    companyId: id,
    status: spec.status ?? "ready",
    statusAt: NOW,
    score: spec.score ?? 50,
    topServiceId: spec.topServiceId ?? null,
    breakdown: BREAKDOWN,
    why: spec.why ? { text: spec.why, uncited: false, label: null, key: null } : null,
  });
  return id;
}

async function service(slug: string) {
  const [row] = await db
    .insert(services)
    .values({ slug, name: `Service ${slug}`, pitch: "p", llmThreshold: 25, ...ACTIVATED })
    .returning({ id: services.id });
  return row?.id as string;
}

async function fit(companyId: string, serviceId: string, score = 82) {
  await db
    .insert(ruleResults)
    .values({
      companyId,
      serviceId,
      score: 30,
      passed: true,
      disqualified: false,
      matches: [],
      rulesUpdatedAt: NOW,
      evaluatedAt: NOW,
    })
    .onConflictDoNothing();
  await insertFit(db, { companyId, serviceId, score });
}

async function contact(companyId: string, name: string, roleKinds: ContactRole[]) {
  const [row] = await db
    .insert(contacts)
    .values({
      companyId,
      name,
      nameKey: name.toLowerCase(),
      roleKinds,
      knownPersonally: true,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning({ id: contacts.id });
  return row?.id as string;
}

async function draft(
  companyId: string,
  slug: string,
  role: ContactRole,
  contactId: string,
  when = NOW,
) {
  const out = await saveDraft(
    db,
    companyId,
    {
      serviceSlug: slug,
      roleKind: role,
      contactId,
      channels: { email: { subject: "Hi", body: "Body" } },
    },
    person,
    when,
  );
  if (!("ok" in out)) throw new Error(`save refused: ${JSON.stringify(out)}`);
}

const leadIds = (body: Record<string, unknown>) =>
  (body.leads as { leadId: string }[]).map((l) => l.leadId);

describe("get_ready_leads", () => {
  test("get_ready_leads returns the Ready column's cards in the board's order", async () => {
    const pentest = await service("pentest");
    const best = await lead("best.example", {
      score: 90,
      topServiceId: pentest,
      why: "Runs on AWS.",
    });
    const mid = await lead("mid.example", { score: 70 });
    const low = await lead("low.example", { score: 50 });
    await lead("sent.example", { status: "contacted", score: 99 });
    await fit(best, pentest, 82);

    const result = await call("get_ready_leads", {});

    expect(result.isError).toBe(false);
    expect(leadIds(result.body)).toEqual([best, mid, low]);
    expect(result.body.leads).toEqual([
      {
        leadId: best,
        name: "Co best.example",
        domain: "best.example",
        status: "ready",
        score: 90,
        scoreLine: "fit 82 · priority ×1.2 · region ×1.0 · source ×1.1 · freshness ×0.9",
        topService: { slug: "pentest", name: "Service pentest", fitScore: 82 },
        why: "Runs on AWS.",
        industries: [],
        drafts: { missing: 0, outdated: 0, current: 0, noLongerSuggested: 0, lastSaved: null },
      },
      expect.objectContaining({ leadId: mid, topService: null, why: null }),
      expect.objectContaining({ leadId: low }),
    ]);
    expect(result.body.nextCursor).toBeNull();
  });

  test("services and sources filters narrow like the board", async () => {
    const web = await service("web");
    const api = await service("api");
    const a = await lead("a.example", { score: 90, topServiceId: web });
    const b = await lead("b.example", { score: 80, topServiceId: api });
    const c = await lead("c.example", { score: 70, topServiceId: web });
    const [src] = await db
      .insert(sources)
      .values({ kind: "yc", name: "YC", config: {}, filters: {} } as typeof sources.$inferInsert)
      .returning({ id: sources.id });
    const sourceId = src?.id as string;
    for (const id of [a, b]) {
      await db.insert(companySources).values({
        companyId: id,
        sourceId,
        facts: {} as typeof companySources.$inferInsert.facts,
        sourceUrl: "https://x.example",
      });
    }

    const byService = await call("get_ready_leads", { services: ["web"] });
    const bySource = await call("get_ready_leads", { sources: [sourceId] });
    const both = await call("get_ready_leads", { services: ["web"], sources: [sourceId] });

    const board = async (f: { services?: string[]; sources?: string[] }) =>
      (await listReady(db, { limit: 25, ...f }, NOW)).items.map((i) => i.companyId);
    expect(leadIds(byService.body)).toEqual(await board({ services: ["web"] }));
    expect(leadIds(byService.body)).toEqual([a, c]);
    expect(leadIds(bySource.body)).toEqual(await board({ sources: [sourceId] }));
    expect(leadIds(both.body)).toEqual([a]);
  });

  test("the next page from nextCursor continues without repeats", async () => {
    for (let i = 0; i < 5; i++) await lead(`l${i}.example`, { score: 90 - i });

    const first = await call("get_ready_leads", { limit: 2 });
    const second = await call("get_ready_leads", {
      limit: 2,
      cursor: first.body.nextCursor as string,
    });
    const third = await call("get_ready_leads", {
      limit: 2,
      cursor: second.body.nextCursor as string,
    });

    const all = [...leadIds(first.body), ...leadIds(second.body), ...leadIds(third.body)];
    expect(all).toHaveLength(5);
    expect(new Set(all).size).toBe(5);
    expect(third.body.nextCursor).toBeNull();
  });

  test("a cursor that does not decode is bad_cursor with a hint to start again", async () => {
    await lead("a.example");

    const result = await call("get_ready_leads", { cursor: "not-a-cursor" });

    expect(result.isError).toBe(true);
    expect(result.body).toMatchObject({
      error: "bad_cursor",
      hint: 'start again without cursor, with the same filters: get_ready_leads {"services":["pentest"]}',
    });
  });

  test("a cursor sent with other filters is bad_cursor", async () => {
    const web = await service("web");
    await lead("a.example", { score: 90, topServiceId: web });
    await lead("b.example", { score: 80, topServiceId: web });
    const first = await call("get_ready_leads", { services: ["web"], limit: 1 });
    const cursor = first.body.nextCursor as string;

    const other = await call("get_ready_leads", { cursor, limit: 1 });
    const same = await call("get_ready_leads", { cursor, services: ["web"], limit: 1 });

    expect(other.body.error).toBe("bad_cursor");
    expect(same.isError).toBe(false);
  });

  test("limit above 25 is invalid naming limit", async () => {
    const result = await call("get_ready_leads", { limit: 26 });

    expect(result.isError).toBe(true);
    expect(result.body.error).toBe("invalid");
    expect(result.body.fields).toEqual([expect.objectContaining({ field: "limit" })]);
  });

  test("the q filter narrows like the board and is part of the cursor's filters", async () => {
    await lead("acme-one.example", { score: 90 });
    await lead("acme-two.example", { score: 80 });
    await lead("other.example", { score: 70 });

    const found = await call("get_ready_leads", { q: "acme", limit: 1 });
    const board = await listReady(db, { q: "acme", limit: 25 }, NOW);
    const other = await call("get_ready_leads", {
      q: "other",
      limit: 1,
      cursor: found.body.nextCursor as string,
    });

    const all = await call("get_ready_leads", { q: "acme" });
    expect(leadIds(all.body)).toEqual(board.items.map((i) => i.companyId));
    expect(leadIds(all.body)).toHaveLength(2);
    expect(found.body.nextCursor).not.toBeNull();
    expect(other.body.error).toBe("bad_cursor");
  });

  test("a wrapped cursor with a bad inner cursor is bad_cursor", async () => {
    await lead("a.example");
    const f = createHash("sha256")
      .update(JSON.stringify({ q: null, services: [], sources: [] }))
      .digest("hex")
      .slice(0, 16);
    const cursor = Buffer.from(JSON.stringify({ f, c: "junk" })).toString("base64url");

    const result = await call("get_ready_leads", { cursor });

    expect(result.body.error).toBe("bad_cursor");
  });

  test("without a limit a page has 20 leads", async () => {
    for (let i = 0; i < 21; i++) await lead(`l${i}.example`, { score: 90 - i });

    const result = await call("get_ready_leads", {});

    expect(leadIds(result.body)).toHaveLength(20);
    expect(result.body.nextCursor).not.toBeNull();
  });

  test("an unknown key is refused", async () => {
    const result = await call("get_ready_leads", { page: 2 });

    expect(result.body.error).toBe("invalid");
  });

  test("a page of 25 with three tags each stays within 18 000 characters", async () => {
    const pentest = await service("pentest");
    for (let i = 0; i < 25; i++) {
      const id = await lead(`company-number-${i}.example`, {
        score: 90 - i,
        topServiceId: pentest,
        why: "Runs a public-facing web app on AWS and has just hired its first security engineer, so an external test is timely. ".repeat(
          2,
        ),
      });
      await fit(id, pentest);
      for (const label of ["Logistics", "Financial services", "Energy and utilities"]) {
        await tagCompany(db, id, { label: `${label} ${i}` }, 0.6);
      }
    }

    const result = await call("get_ready_leads", { limit: 25 });

    expect(leadIds(result.body)).toHaveLength(25);
    expect(result.text.length).toBeLessThanOrEqual(18_000);
    expectWithinBudget(result);
  });
});

describe("slot summaries", () => {
  test("a lead's draft summary counts missing, outdated, current and no-longer-suggested slots and names the last save", async () => {
    const pentest = await service("pentest");
    const audit = await service("audit");
    await service("retired");
    const id = await lead("loman.example", { topServiceId: pentest });
    await fit(id, pentest);
    await fit(id, audit);
    const biff = await contact(id, "Biff Loman", ["founder"]);
    const happy = await contact(id, "Happy Loman", ["technical"]);
    await draft(id, "pentest", "founder", biff, at(1));
    await draft(id, "pentest", "technical", happy, at(2));
    await draft(id, "audit", "founder", biff, at(3));
    await draft(id, "retired", "founder", biff, at(4));
    await db
      .update(fits)
      .set({ supersededAt: NOW })
      .where(and(eq(fits.companyId, id), eq(fits.serviceId, pentest)));
    await insertFit(db, { companyId: id, serviceId: pentest, score: 60 });

    const summary = (await slotSummaries(db, [id], at(60))).get(id);

    expect(summary).toEqual({
      missing: 1,
      outdated: 2,
      current: 1,
      noLongerSuggested: 1,
      lastSaved: { by: setup.user.name, via: "web", at: at(4).toISOString() },
    });
  });

  test("the summaries of a page of 25 take the same number of queries as of one", async () => {
    const pentest = await service("pentest");
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      const id = await lead(`l${i}.example`, { topServiceId: pentest });
      await fit(id, pentest);
      const person = await contact(id, `Person ${i}`, ["founder"]);
      if (i % 2 === 0) await draft(id, "pentest", "founder", person);
      ids.push(id);
    }
    const counted = await countingDb();
    try {
      await slotSummaries(counted.db, ids.slice(0, 1), NOW);
      const one = counted.count();
      counted.reset();
      const out = await slotSummaries(counted.db, ids, NOW);

      expect(counted.count()).toBe(one);
      expect(out.size).toBe(25);
    } finally {
      await counted.close();
    }
  });
});

describe("get_lead_brief", () => {
  test("a brief lists the lead's live tag labels, best first", async () => {
    const id = await lead("acme.example");
    const other = await lead("other.example");
    await tagCompany(db, id, { label: "Banking" }, 0.5);
    await tagCompany(db, id, { label: "Logistics" }, 0.9);
    await tagCompany(db, other, { label: "Energy" }, 0.7);

    const result = await call("get_lead_brief", { leadIds: ["acme.example", "other.example"] });

    expect(result.body.leads).toEqual([
      expect.objectContaining({ leadId: id, industries: ["Logistics", "Banking"] }),
      expect.objectContaining({ leadId: other, industries: ["Energy"] }),
    ]);
  });

  test("the brief of a lead without tags lists none", async () => {
    await lead("acme.example");
    const result = await call("get_lead_brief", { leadIds: ["acme.example"] });
    expect(result.body.leads).toEqual([expect.objectContaining({ industries: [] })]);
  });

  test("get_lead_brief returns a contacted lead's card by domain", async () => {
    const id = await lead("acme.example", { status: "contacted", score: 61 });

    const result = await call("get_lead_brief", { leadIds: ["acme.example"] });

    expect(result.isError).toBe(false);
    expect(result.body.leads).toEqual([
      expect.objectContaining({ leadId: id, status: "contacted", score: 61 }),
    ]);
  });

  test("a lead id given as WWW.Acme.Example resolves to the company", async () => {
    const id = await lead("acme.example");

    const result = await call("get_lead_brief", { leadIds: ["WWW.Acme.Example"] });

    expect(leadIds(result.body)).toEqual([id]);
  });

  test("an unknown lead id is a not_found item pointing to get_ready_leads", async () => {
    const id = await lead("acme.example");

    const result = await call("get_lead_brief", {
      leadIds: ["nobody.invalid", id, "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01"],
    });

    expect(result.isError).toBe(false);
    expect(result.body.leads).toEqual([
      {
        ok: false,
        leadId: "nobody.invalid",
        error: "not_found",
        message: "no lead with id nobody.invalid",
        hint: expect.stringContaining("get_ready_leads"),
        candidates: [],
      },
      expect.objectContaining({ leadId: id }),
      {
        ok: false,
        leadId: "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01",
        error: "not_found",
        message: "no lead with id 0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01",
        hint: expect.stringContaining("get_ready_leads"),
        candidates: [],
      },
    ]);
  });

  test("a misspelled company name is not_found, with the closest lead first among up to three candidates", async () => {
    const megacorp = await lead("megacorp.example", { name: "Megacorp Systems" });
    const weaker = await lead("megacorp-sys.example", { name: "Megacorp Sys" });
    await lead("megabyte.example", { name: "Megabyte Labs" });
    await lead("initrode.example", { name: "Initrode Software" });
    await lead("acme-robotics.example", { name: "Acme Robotics" });
    await lead("acme-foods.example", { name: "Acme Foods" });
    await lead("acme-tools.example", { name: "Acme Tools" });
    await lead("acme-rockets.example", { name: "Acme Rockets" });

    const result = await call("get_lead_brief", { leadIds: ["Megacrop Systems", "acme"] });

    const [misspelled, acme] = result.body.leads as {
      error: string;
      hint: string;
      candidates: { leadId: string; name: string; domain: string }[];
    }[];
    expect(misspelled).toMatchObject({ ok: false, error: "not_found", leadId: "Megacrop Systems" });
    expect(misspelled?.candidates[0]).toEqual({
      leadId: megacorp,
      name: "Megacorp Systems",
      domain: "megacorp.example",
    });
    expect(misspelled?.candidates.map((c) => c.leadId).slice(0, 2)).toEqual([megacorp, weaker]);
    expect(misspelled?.hint).toBe(
      `did you mean one of these? retry get_lead_brief with its id, like get_lead_brief ${JSON.stringify({ leadIds: [megacorp] })}`,
    );
    expect(acme?.candidates).toHaveLength(3);
    expect(acme?.candidates.every((c) => c.name.startsWith("Acme"))).toBe(true);
  });

  test("a domain that matches no lead is compared by its name part, not its top-level domain", async () => {
    const megacorp = await lead("megacorp.example", { name: "Megacorp Systems" });
    await lead("other.example", { name: "Example Holdings" });

    const result = await call("get_lead_brief", { leadIds: ["megacorp.com", "nobody.example"] });

    const [byName, byTld] = result.body.leads as { candidates: { leadId: string }[] }[];
    expect(byName?.candidates.map((c) => c.leadId)).toEqual([megacorp]);
    expect(byTld?.candidates).toEqual([]);
  });

  test("a not_found candidate may be a lead in any status", async () => {
    const contacted = await lead("initrode.example", {
      name: "Initrode Software",
      status: "contacted",
    });

    const result = await call("get_lead_brief", { leadIds: ["Initrode"] });

    const [missing] = result.body.leads as { candidates: { leadId: string }[] }[];
    expect(missing?.candidates.map((c) => c.leadId)).toEqual([contacted]);
  });

  test("a write sent with a company name as its lead id is refused with candidates and saves nothing", async () => {
    const megacorp = await lead("megacorp.example", { name: "Megacorp Systems" });

    const result = await call("save_contacts", {
      items: [{ leadId: "Megacorp Systems", name: "Dana Smith", knownPersonally: true }],
    });

    const [item] = (result.body.items ?? []) as {
      ok: boolean;
      error: string;
      candidates: { leadId: string }[];
    }[];
    expect(item).toMatchObject({ ok: false, error: "not_found" });
    expect(item?.candidates.map((c) => c.leadId)).toEqual([megacorp]);
    expect(await db.select().from(contacts).where(eq(contacts.companyId, megacorp))).toEqual([]);
  });

  test("an unknown key on get_lead_brief is refused", async () => {
    const result = await call("get_lead_brief", { leadIds: ["a.example"], full: true });

    expect(result.body.error).toBe("invalid");
  });

  test("more than 25 leadIds is too_many", async () => {
    const result = await call("get_lead_brief", {
      leadIds: Array.from({ length: 26 }, (_, i) => `l${i}.example`),
    });

    expect(result.body.error).toBe("too_many");
  });
});
