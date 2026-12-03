import { beforeEach, describe, expect, test } from "bun:test";
import {
  type ContactsView,
  type LeadDetail,
  type LeadFit,
  type LeadSlots,
  type LogPage,
  signalKey,
} from "@willy/shared";
import { and, eq, isNull } from "drizzle-orm";
import { companyDetails } from "../src/companies/detail";
import { contactViews } from "../src/contacts/read";
import { hideContact, saveContact } from "../src/contacts/save";
import type { Db } from "../src/db/client";
import {
  attachments,
  contacts,
  fits,
  leadEntries,
  ruleResults,
  services,
  signalFlags,
  signals,
} from "../src/db/schema";
import { saveDraft } from "../src/drafts/save";
import { slotsOf } from "../src/drafts/slots";
import { objectKey } from "../src/entries/attachments";
import { entriesOf } from "../src/entries/batch";
import { leadEvaluations } from "../src/leads/read";
import { countingDb, insertFit, TEST_USER, testApp } from "./helpers";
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

const SHARED = {
  type: "tech" as const,
  url: "https://shared.example/",
  value: { name: "Uncle Ben" },
};

/** Gives the lead the shared signal, cited by the first service's rule match. */
async function shareSignal(companyId: string, minutesAgo: number, evidence: string) {
  const key = signalKey(SHARED);
  await db.insert(signals).values({
    companyId,
    step: "http",
    type: SHARED.type,
    value: SHARED.value,
    url: SHARED.url,
    strength: "strong",
    observedAt: at(minutesAgo),
    key,
    evidence,
  });
  const [service] = await db
    .select({ id: services.id })
    .from(services)
    .where(eq(services.slug, "ord-1"));
  await db
    .update(ruleResults)
    .set({
      matches: [
        {
          ruleId: "r-shared",
          label: "Runs Uncle Ben",
          points: 10,
          disqualify: false,
          signalKeys: [key],
          checked: [],
        },
      ],
    })
    .where(
      and(eq(ruleResults.companyId, companyId), eq(ruleResults.serviceId, service?.id as string)),
    );
  return key;
}

/** Supersedes the lead's current fit for the service with one of the given score. */
async function refit(companyId: string, slug: string, score: number) {
  const [service] = await db
    .select({ id: services.id })
    .from(services)
    .where(eq(services.slug, slug));
  const serviceId = service?.id as string;
  await db
    .update(fits)
    .set({ supersededAt: at(1) })
    .where(
      and(eq(fits.companyId, companyId), eq(fits.serviceId, serviceId), isNull(fits.supersededAt)),
    );
  await insertFit(db, { companyId, serviceId, score }, { trigger: "evidence_changed" });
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

const withoutContacted = (fits: LeadFit[]) =>
  fits.map((f) => ({ ...f, latest: { ...f.latest, contactedAt: [] } }));

describe("batched Lead page reads", () => {
  test("batched reads equal the single-lead routes", async () => {
    const leads = [
      await seedOrdinaryLead(db),
      await seedOrdinaryLead(db),
      await seedOrdinaryLead(db),
    ].map((l) => l.companyId);
    const [first, second, third] = leads as [string, string, string];
    const person = { userId: setup.user.id, via: "web" } as const;
    const key = await shareSignal(first, 5, "seen on the first lead");
    await shareSignal(second, 50, "seen on the second lead");
    await db.insert(signalFlags).values({ companyId: second, signalKey: key, signalType: "tech" });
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
    await refit(second, "ord-1", 61);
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

    const [details, evaluations, contactsBy, slotsBy, entriesBy] = await Promise.all([
      companyDetails(db, leads),
      leadEvaluations(db, leads, NOW),
      contactViews(db, leads, NOW),
      slotsOf(db, leads, NOW),
      entriesOf(db, leads),
    ]);

    for (const id of leads) {
      const lead = await get<LeadDetail>(`/leads/${id}`);
      expect(details.get(id)).toEqual(lead.company);
      const evaluation = evaluations.get(id);
      expect(evaluation && withoutContacted(evaluation.fits)).toEqual(withoutContacted(lead.fits));
      expect(evaluation?.evaluations).toEqual(lead.evaluations);
      expect(evaluation?.facts).toEqual(lead.facts);
      expect(contactsBy.get(id)).toEqual(await get<ContactsView>(`/leads/${id}/contacts`));
      expect(slotsBy.get(id)).toEqual(await get<LeadSlots>(`/leads/${id}/drafts`));
      const log = await get<LogPage>(`/leads/${id}/log?limit=100`);
      expect(entriesBy.get(id) ?? []).toEqual(
        log.items.flatMap((item) => (item.kind === "entry" ? [item.entry] : [])),
      );
    }

    const ord1 = (id: string) => evaluations.get(id)?.fits.find((f) => f.serviceSlug === "ord-1");
    expect([first, second, third].map((id) => [ord1(id)?.total, ord1(id)?.latest.score])).toEqual([
      [1, 85],
      [2, 61],
      [1, 85],
    ]);
    const slot = (id: string) =>
      slotsBy
        .get(id)
        ?.suggested.find((v) => v.service.slug === "ord-2" && v.roleKind === "founder");
    expect([first, second, third].map((id) => slot(id)?.versions)).toEqual([1, 1, 2]);
    const outdated = (id: string) =>
      [...(slotsBy.get(id)?.suggested ?? []), ...(slotsBy.get(id)?.noLongerSuggested ?? [])]
        .filter((v) => v.service.slug === "ord-1")
        .flatMap((v) => v.outdated);
    expect([first, second, third].map(outdated)).toEqual([
      ["contact_hidden"],
      ["newer_fit", "newer_fit"],
      [],
    ]);
    const badged = (id: string) =>
      contactsBy
        .get(id)
        ?.contacts.flatMap((c) => c.urls.flatMap((u) => u.sources))
        .filter((src) => src.source === "user")
        .map((src) => src.label);
    expect([first, second, third].map(badged)).toEqual([[], [], [TEST_USER.name]]);
    expect([first, second, third].map((id) => entriesBy.get(id)?.length ?? 0)).toEqual([2, 1, 0]);

    const views = (id: string) =>
      evaluations
        .get(id)
        ?.evaluations.flatMap((e) => e.matches)
        .flatMap((m) => m.signals)
        .filter((s) => s.key === key);
    expect(views(first)).toEqual([
      expect.objectContaining({
        flagged: false,
        signal: expect.objectContaining({ evidence: "seen on the first lead" }),
      }),
    ]);
    expect(views(second)).toEqual([
      expect.objectContaining({
        flagged: true,
        signal: expect.objectContaining({
          evidence: "seen on the second lead",
          observedAt: at(50).toISOString(),
        }),
      }),
    ]);
    expect(evaluations.get(second)?.flagged.has(key)).toBe(true);
    expect(evaluations.get(first)?.flagged.has(key)).toBe(false);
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
      leadEvaluations(db, ids, NOW),
      contactViews(db, ids, NOW),
      slotsOf(db, ids, NOW),
      entriesOf(db, ids),
    ]);
    expect(sizes.map((m) => m.size)).toEqual([0, 0, 0, 0, 0]);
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
        () => leadEvaluations(counting.db, ids, NOW),
        () => contactViews(counting.db, ids, NOW),
        () => slotsOf(counting.db, ids, NOW),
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
