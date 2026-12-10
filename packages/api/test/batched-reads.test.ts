import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactsView, LeadDetail, LeadSlots, LogPage } from "@willy/shared";
import { and, eq } from "drizzle-orm";
import { companyDetails } from "../src/companies/detail";
import { contactViews } from "../src/contacts/read";
import { hideContact, saveContact } from "../src/contacts/save";
import type { Db } from "../src/db/client";
import { attachments, contacts, leadEntries } from "../src/db/schema";
import { saveDraft } from "../src/drafts/save";
import { slotsOf } from "../src/drafts/slots";
import { objectKey } from "../src/entries/attachments";
import { entriesOf } from "../src/entries/batch";
import { countingDb, TEST_USER, testApp } from "./helpers";
import { seedOrdinaryLead } from "./mcp-helpers";

const NOW = new Date("2026-12-03T12:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;

beforeEach(async () => {
  setup = await testApp({ now: () => NOW });
  db = setup.db;
});

async function get<T>(path: string): Promise<T> {
  const res = await setup.app.request(path);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

async function addEntry(companyId: string, minutesAgo: number, text: string) {
  const [row] = await db
    .insert(leadEntries)
    .values({ companyId, userId: setup.user.id, text, createdAt: at(minutesAgo) })
    .returning({ id: leadEntries.id });
  return row?.id as string;
}

async function attach(companyId: string, entryId: string, filename: string, deleted = false) {
  const id = crypto.randomUUID();
  await db.insert(attachments).values({
    id,
    companyId,
    entryId,
    uploadedBy: setup.user.id,
    objectKey: objectKey(companyId, id),
    filename,
    contentType: "application/pdf",
    sizeBytes: 1_000,
    createdAt: at(1),
    deletedAt: deleted ? at(0) : null,
  });
}

describe("batched Lead page reads", () => {
  test("batched reads equal the single-lead routes", async () => {
    const leads = [
      await seedOrdinaryLead(db),
      await seedOrdinaryLead(db),
      await seedOrdinaryLead(db),
    ].map((l) => l.companyId);
    const [first, second, third] = leads as [string, string, string];
    const person = { userId: setup.user.id, via: "web" } as const;
    const [contact] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(eq(contacts.companyId, first))
      .orderBy(contacts.name);
    expect(
      await hideContact(db, contact?.id as string, { userId: setup.user.id, via: "web" }, NOW),
    ).toEqual({ ok: true, unchanged: false });
    const older = await addEntry(first, 30, "Met Willy at the diner.");
    await addEntry(first, 10, "Sent the pitch.");
    await attach(first, older, "pitch.pdf");
    await attach(first, older, "gone.pdf", true);
    await addEntry(second, 20, "Howard said no.");
    const added = await saveContact(
      db,
      third,
      {
        name: "Charley Weaver",
        roleKinds: ["executive"],
        addUrls: ["https://www.linkedin.com/in/charley-weaver"],
      },
      person,
      NOW,
    );
    expect("ok" in added).toBe(true);
    const [founder] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.companyId, third), eq(contacts.name, "Person 00")));
    const second_version = await saveDraft(
      db,
      third,
      {
        serviceSlug: "ord-2",
        roleKind: "founder",
        contactId: founder?.id,
        channels: { linkedinNote: "A shorter note." },
      },
      person,
      NOW,
    );
    expect("ok" in second_version).toBe(true);

    const [details, contactsBy, slotsBy, entriesBy] = await Promise.all([
      companyDetails(db, leads),
      contactViews(db, leads),
      slotsOf(db, leads),
      entriesOf(db, leads),
    ]);

    for (const id of leads) {
      const lead = await get<LeadDetail>(`/leads/${id}`);
      expect(details.get(id)).toEqual(lead.company);
      expect(contactsBy.get(id)).toEqual(await get<ContactsView>(`/leads/${id}/contacts`));
      expect(slotsBy.get(id)).toEqual(await get<LeadSlots>(`/leads/${id}/drafts`));
      const log = await get<LogPage>(`/leads/${id}/log?limit=100`);
      expect(entriesBy.get(id) ?? []).toEqual(
        log.items.flatMap((item) => (item.kind === "entry" ? [item.entry] : [])),
      );
    }

    const slot = (id: string) =>
      slotsBy
        .get(id)
        ?.suggested.find((v) => v.service.slug === "ord-2" && v.roleKind === "founder");
    expect([first, second, third].map((id) => slot(id)?.versions)).toEqual([1, 1, 2]);
    const outdated = (id: string) =>
      [...(slotsBy.get(id)?.suggested ?? []), ...(slotsBy.get(id)?.noLongerSuggested ?? [])]
        .filter((v) => v.service.slug === "ord-1")
        .flatMap((v) => v.outdated);
    expect([first, second, third].map(outdated)).toEqual([["contact_hidden"], [], []]);
    const badged = (id: string) =>
      contactsBy
        .get(id)
        ?.contacts.flatMap((c) => c.urls.flatMap((u) => u.sources))
        .filter((src) => src.source === "user")
        .map((src) => src.label);
    expect([first, second, third].map(badged)).toEqual([[], [], [TEST_USER.name]]);
    expect([first, second, third].map((id) => entriesBy.get(id)?.length ?? 0)).toEqual([2, 1, 0]);

    expect(contactsBy.get(first)?.hidden).toHaveLength(1);
    expect(entriesBy.get(first)?.map((e) => e.text)).toEqual([
      "Sent the pitch.",
      "Met Willy at the diner.",
    ]);
    expect(entriesBy.get(first)?.[1]?.attachments.map((a) => a.filename)).toEqual(["pitch.pdf"]);
  });

  test("the cores take more ids than Postgres takes bind parameters", async () => {
    const ids = Array.from({ length: 70_000 }, () => crypto.randomUUID());
    const sizes = await Promise.all([
      companyDetails(db, ids),
      contactViews(db, ids),
      slotsOf(db, ids),
      entriesOf(db, ids),
    ]);
    expect(sizes.map((m) => m.size)).toEqual([0, 0, 0, 0]);
  });

  test("batched reads run a fixed number of statements", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await seedOrdinaryLead(db)).companyId);
    await addEntry(ids[0] as string, 10, "Called Howard.");
    const counting = await countingDb();
    const counts = async () => {
      const out: number[] = [];
      const cores = [
        () => companyDetails(counting.db, ids),
        () => contactViews(counting.db, ids),
        () => slotsOf(counting.db, ids),
        () => entriesOf(counting.db, ids),
      ];
      for (const core of cores) {
        counting.reset();
        const found = await core();
        expect(found.size).toBeGreaterThan(0);
        out.push(counting.count());
      }
      return out;
    };
    try {
      const few = await counts();
      for (let i = 0; i < 27; i++) ids.push((await seedOrdinaryLead(db)).companyId);
      expect(await counts()).toEqual(few);
    } finally {
      await counting.close();
    }
  }, 60_000);
});
