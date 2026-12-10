import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, contacts, leadTransitions, services } from "../src/db/schema";
import { saveDraft } from "../src/drafts/save";
import { createEntry, deleteEntry } from "../src/entries/write";
import { ensureLead, transitionLead } from "../src/leads/lifecycle";
import { ACTIVATED, captureRefresh, resetDb, seedUser, testDb } from "./helpers";

let db: Db;
let refresh: ReturnType<typeof captureRefresh>;
let userId: string;
const t = new Date("2026-12-01T10:00:00Z");

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  userId = (await seedUser(db)).id;
  refresh = captureRefresh();
});

afterEach(() => refresh.restore());

const subjects = () => refresh.messages.map((m) => m.subject).sort();
const clear = () => {
  refresh.messages.length = 0;
};
const lead = (id: string) => `refresh.lead.${id}`;
const card = (id: string) => `refresh.card.${id}`;
const log = (id: string) => `refresh.leadLog.${id}`;
const itemsOn = (subject: string) =>
  refresh.messages.filter((m) => m.subject === subject).flatMap((m) => m.itemIds);

async function service(slug: string) {
  await db.insert(services).values({ slug, name: `Service ${slug}`, pitch: "pitch", ...ACTIVATED });
}

/** A company and its lead, with the messages so far cleared. */
async function company(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, row.id, t));
  clear();
  return row;
}

describe("lead and board", () => {
  test("a new lead publishes its card, its lead and its first history row", async () => {
    const [row] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    const id = row?.id as string;

    await db.transaction((tx) => ensureLead(tx, id, t));

    const [first] = await db
      .select({ id: leadTransitions.id })
      .from(leadTransitions)
      .where(eq(leadTransitions.companyId, id));
    expect(subjects()).toEqual([card(id), lead(id), log(id)].sort());
    expect(itemsOn(log(id))).toEqual([first?.id as string]);

    clear();
    await db.transaction((tx) => ensureLead(tx, id, t));
    expect(refresh.messages).toEqual([]);
  });

  test("a status move publishes lead, card and the transition as a log item", async () => {
    const loman = await company();

    const moved = await transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId);

    expect(subjects()).toEqual([card(loman.id), lead(loman.id), log(loman.id)].sort());
    expect(itemsOn(log(loman.id))).toEqual([moved.id]);
  });

  test("a refused move publishes nothing", async () => {
    const loman = await company();
    await transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId);
    clear();

    await expect(
      transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId),
    ).rejects.toThrow();

    expect(refresh.messages).toEqual([]);
  });

  test("a refused move publishes nothing", async () => {
    const loman = await company();
    await transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId);
    clear();

    await expect(
      transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId),
    ).rejects.toThrow();

    expect(refresh.messages).toEqual([]);
  });
});

describe("log", () => {
  test("adding an entry publishes the entry id on the lead's log, the card and the lead", async () => {
    const loman = await company();

    const written = await createEntry(
      db,
      null,
      loman.id,
      { id: userId, name: "Willy" },
      { text: "Called Howard", attachmentIds: [] },
      t,
    );

    expect(subjects()).toEqual([card(loman.id), lead(loman.id), log(loman.id)].sort());
    expect(itemsOn(log(loman.id))).toEqual([written.id]);

    clear();
    await deleteEntry(db, loman.id, written.id, t);
    expect(subjects()).toEqual([card(loman.id), lead(loman.id), log(loman.id)].sort());
    expect(itemsOn(log(loman.id))).toEqual([written.id]);

    clear();
    expect(await deleteEntry(db, loman.id, written.id, t)).toBeNull();
    expect(refresh.messages).toEqual([]);
  });
});

describe("drafts", () => {
  test("saving a draft publishes its lead", async () => {
    await service("pentest");
    const loman = await company();
    const [biff] = await db
      .insert(contacts)
      .values({
        companyId: loman.id,
        name: "Biff Loman",
        nameKey: "biff loman",
        roleKinds: ["technical"],
        knownPersonally: true,
        createdAt: t,
        updatedAt: t,
      })
      .returning({ id: contacts.id });
    clear();

    const out = await saveDraft(
      db,
      loman.id,
      {
        serviceSlug: "pentest",
        roleKind: "technical",
        contactId: biff?.id,
        channels: { email: { subject: "Hi", body: "Body" } },
      },
      { userId, via: "web" },
      t,
    );

    expect("ok" in out).toBe(true);
    expect(subjects()).toEqual([lead(loman.id)]);
  });
});
