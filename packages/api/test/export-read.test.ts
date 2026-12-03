import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadDetail, LeadFit } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, contacts, leadEntries, leads, services } from "../src/db/schema";
import { readExport } from "../src/export/read";
import { readyCards } from "../src/leads/lists";
import { ACTIVATED, countingDb, testApp } from "./helpers";
import { seedOrdinaryLead } from "./mcp-helpers";

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
let appNow = new Date();

beforeEach(async () => {
  setup = await testApp({ now: () => appNow });
  db = setup.db;
});

const withoutContactedAt = (fits: LeadFit[]) =>
  fits.map((f) => ({ ...f, latest: { ...f.latest, contactedAt: [] } }));

describe("readExport", () => {
  test("a write after the snapshot is in no part of the export", async () => {
    const one = (await seedOrdinaryLead(db)).companyId;
    const two = (await seedOrdinaryLead(db)).companyId;
    await db.insert(leadEntries).values({
      companyId: two,
      userId: setup.user.id,
      text: "Met Bernard.",
      createdAt: new Date(0),
    });
    const written: Date[] = [];
    const afterSnapshot = async () => {
      const [third] = await db
        .insert(companies)
        .values({ domain: "late.example", name: "Late Co" })
        .returning({ id: companies.id });
      const [lead] = await db
        .insert(leads)
        .values({
          companyId: third?.id as string,
          status: "ready",
          statusAt: sql`now()`,
          score: 99,
        })
        .returning({ statusAt: leads.statusAt });
      await db.update(leads).set({ score: 1 }).where(eq(leads.companyId, one));
      const [contact] = await db
        .select({ id: contacts.id })
        .from(contacts)
        .where(eq(contacts.companyId, two))
        .limit(1);
      await db
        .update(contacts)
        .set({ hiddenAt: sql`now()`, hiddenBy: setup.user.id })
        .where(eq(contacts.id, contact?.id as string));
      const [entry] = await db
        .insert(leadEntries)
        .values({
          companyId: two,
          userId: setup.user.id,
          text: "Late note.",
          createdAt: sql`now()`,
        })
        .returning({ createdAt: leadEntries.createdAt });
      written.push(lead?.statusAt as Date, entry?.createdAt as Date);
    };

    const snapshot = await readExport(db, {}, { afterSnapshot });

    expect(snapshot.leads.map((l) => l.card.companyId).sort()).toEqual([one, two].sort());
    const byId = new Map(snapshot.leads.map((l) => [l.card.companyId, l]));
    expect(byId.get(one)?.card.score).toBe(70);
    const second = byId.get(two);
    expect(second?.entries.map((e) => e.text)).toEqual(["Met Bernard."]);
    expect(second?.contacts.contacts).toHaveLength(4);
    expect(second?.contacts.hidden).toHaveLength(0);
    for (const at of written) expect(new Date(snapshot.asOf).getTime()).toBeLessThan(at.getTime());
  });

  test("the snapshot holds every lead the board shows, in its order", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await seedOrdinaryLead(db)).companyId);
    const topOf = async (slug: string) =>
      (await db.select({ id: services.id }).from(services).where(eq(services.slug, slug)))[0]?.id;
    for (const [i, id] of ids.entries()) {
      await db
        .update(leads)
        .set({ topServiceId: await topOf(i === 3 ? "ord-2" : "ord-1"), score: 60 + (i % 2) })
        .where(eq(leads.companyId, id));
    }
    const query = { services: ["ord-1"] };

    const snapshot = await readExport(db, query);

    const board = await readyCards(db, query, new Date(snapshot.asOf));
    expect(snapshot.leads.map((l) => l.card.companyId)).toEqual(board.map((c) => c.companyId));
    expect(snapshot.leads).toHaveLength(3);
    expect(snapshot.leads.map((l) => l.card.companyId)).not.toContain(ids[3]);
    expect(snapshot.query).toEqual(query);
  });

  test("the snapshot's lead data equals the Lead page", async () => {
    for (let i = 0; i < 3; i++) await seedOrdinaryLead(db);

    const snapshot = await readExport(db, {});
    appNow = new Date(snapshot.asOf);

    expect(snapshot.leads).toHaveLength(3);
    for (const lead of snapshot.leads) {
      const res = await setup.app.request(`/leads/${lead.card.companyId}`);
      expect(res.status).toBe(200);
      const page = (await res.json()) as LeadDetail;
      expect(withoutContactedAt(lead.detail.fits)).toEqual(withoutContactedAt(page.fits));
      expect(lead.detail.evaluations).toEqual(page.evaluations);
      expect(lead.detail.company).toEqual(page.company);
    }
  });

  test("the snapshot carries every service in every state", async () => {
    await db.insert(services).values([
      { slug: "on", name: "On", pitch: "p", ...ACTIVATED },
      { slug: "off", name: "Off", pitch: "p", active: false, activatedAt: ACTIVATED.activatedAt },
      { slug: "never", name: "Never", pitch: "p", active: false },
    ]);

    const snapshot = await readExport(db, {});

    expect(snapshot.services.map((s) => s.slug).sort()).toEqual(["never", "off", "on"]);
    expect(snapshot.leads).toEqual([]);
    expect(snapshot.cutoff).toEqual(expect.any(Number));
  });

  test("the export runs a fixed number of statements", async () => {
    for (let i = 0; i < 3; i++) await seedOrdinaryLead(db);
    const counting = await countingDb();
    const statements = async (leadCount: number) => {
      counting.reset();
      const snapshot = await readExport(counting.db, {});
      expect(snapshot.leads).toHaveLength(leadCount);
      return counting.count();
    };
    try {
      const few = await statements(3);
      for (let i = 0; i < 27; i++) await seedOrdinaryLead(db);
      expect(await statements(30)).toBe(few);
    } finally {
      await counting.close();
    }
  }, 60_000);
});
