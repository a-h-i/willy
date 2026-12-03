import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactRole, DraftSave, DraftSaveResult, DraftVersions } from "@willy/shared";
import { eq } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import {
  companies,
  contacts,
  customerProfileServices,
  customerProfiles,
  drafts,
  leads,
  ruleResults,
  services,
} from "../src/db/schema";
import { draftVersions, saveDraft } from "../src/drafts/save";
import type { Actor } from "../src/offer/actor";
import { BadCursorError } from "../src/pagination";
import { deleteService } from "../src/services/repo";
import {
  ACTIVATED,
  captureRefresh,
  heldTransaction,
  insertFit,
  lockWaits,
  testApp,
} from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";

let app: App;
let db: Db;
let person: Actor;
let agent: Actor;
let userName: string;
let signIn: Awaited<ReturnType<typeof testApp>>["signIn"];

beforeEach(async () => {
  const made = await testApp({ now: () => NOW });
  ({ app, db, signIn } = made);
  person = { userId: made.user.id, via: "web" };
  agent = { userId: made.user.id, via: "Claude Desktop" };
  userName = made.user.name;
});

/** A company with a lead in `new`. */
async function lead(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, status: "new", statusAt: NOW });
  return row.id;
}

async function service(slug = "pentest", activated = true) {
  const [row] = await db
    .insert(services)
    .values({
      slug,
      name: `Service ${slug}`,
      pitch: "p",
      llmThreshold: 25,
      ...(activated ? ACTIVATED : {}),
    })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** Gives the lead a current fit for the service that passes the ranking cutoff. */
async function fit(companyId: string, serviceId: string, score = 80) {
  await db.insert(ruleResults).values({
    companyId,
    serviceId,
    score: 30,
    passed: true,
    disqualified: false,
    matches: [],
    rulesUpdatedAt: NOW,
    evaluatedAt: NOW,
  });
  return insertFit(db, { companyId, serviceId, score });
}

async function contact(
  companyId: string,
  name: string,
  roleKinds: ContactRole[] = ["technical"],
  email: string | null = null,
) {
  const [row] = await db
    .insert(contacts)
    .values({
      companyId,
      name,
      nameKey: name.toLowerCase(),
      roleKinds,
      email,
      knownPersonally: true,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning({ id: contacts.id });
  if (!row) throw new Error("contact not created");
  return row.id;
}

const email = (subject: string, body: string) => ({ email: { subject, body } });

const input = (contactId: string | undefined, channels: DraftSave["channels"]): DraftSave => ({
  serviceSlug: "pentest",
  roleKind: "technical",
  ...(contactId ? { contactId } : {}),
  channels,
});

async function save(companyId: string, draft: DraftSave, actor = person, now = NOW) {
  const out = await saveDraft(db, companyId, draft, actor, now);
  if (!("ok" in out)) throw new Error(`save refused: ${JSON.stringify(out)}`);
  return out;
}

/** A page of the slot's versions; fails on a refusal. */
async function versions(...args: Parameters<typeof draftVersions>) {
  const out = await draftVersions(...args);
  if ("error" in out) throw new Error(`versions refused: ${JSON.stringify(out)}`);
  return out;
}

const rows = (companyId: string) =>
  db.select().from(drafts).where(eq(drafts.companyId, companyId)).orderBy(drafts.seq);

const current = async (companyId: string) =>
  (await rows(companyId)).filter((d) => d.supersededAt === null);

describe("saving a draft", () => {
  test("the first save of a slot is version 1 with author, via web and the service's current fit", async () => {
    const loman = await lead();
    const pentest = await service();
    const theFit = await fit(loman, pentest);
    const biff = await contact(loman, "Biff Loman");

    const out = await save(loman, input(biff, email("Hello", "Body")));

    expect(out.unchanged).toBe(false);
    expect(out.supersededId).toBeNull();
    expect(out.draft).toEqual({
      id: out.draft.id,
      seq: 1,
      service: { slug: "pentest", name: "Service pentest" },
      roleKind: "technical",
      contact: { id: biff, name: "Biff Loman", roleKinds: ["technical"] },
      channels: {
        email: { subject: "Hello", body: "Body" },
        linkedinNote: "",
        linkedinFollowup: "",
      },
      emailWords: 1,
      author: { id: person.userId, name: userName },
      via: "web",
      model: null,
      fit: { id: theFit.id, score: 80, at: theFit.createdAt.toISOString() },
      createdAt: NOW.toISOString(),
      supersededAt: null,
      basedOnId: null,
    });
    const [stored] = await rows(loman);
    expect(stored?.fitSeq).toBe(theFit.seq);
  });

  test("the draft view counts the email body's whitespace-separated words, greeting and sign-off included", async () => {
    const loman = await lead();
    const pentest = await service();
    await fit(loman, pentest);
    const biff = await contact(loman, "Biff Loman");

    const written = await save(
      loman,
      input(biff, email("Hello", "Hi Biff,\n\nwe  looked at\tyour API.\n\nBest,\nWilly")),
    );
    const cleared = await save(loman, input(biff, email("Hello", "")));

    expect(written.draft.emailWords).toBe(9);
    expect(cleared.draft.emailWords).toBe(0);
  });

  test("a save records the profiles linked to the service at save", async () => {
    const loman = await lead();
    const pentest = await service();
    const biff = await contact(loman, "Biff Loman");
    const [cto] = await db
      .insert(customerProfiles)
      .values({ name: "CTO at a scale-up", createdAt: NOW, updatedAt: NOW })
      .returning({ id: customerProfiles.id });
    if (!cto) throw new Error("profile not created");
    await db.insert(customerProfileServices).values({ profileId: cto.id, serviceId: pentest });

    await save(loman, input(biff, email("Hello", "Body")));

    expect((await rows(loman)).map((d) => d.profileIds)).toEqual([[cto.id]]);
  });

  test("a second save supersedes the first and records it as based_on", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    const first = await save(loman, input(biff, email("Hello", "Body")));

    const second = await save(loman, input(biff, email("Hello again", "Body")), agent, at(5));

    expect(second.supersededId).toBe(first.draft.id);
    expect(second.draft).toMatchObject({
      basedOnId: first.draft.id,
      via: "Claude Desktop",
      supersededAt: null,
      createdAt: at(5).toISOString(),
    });
    expect(second.draft.seq).toBeGreaterThan(first.draft.seq);
    const stored = await rows(loman);
    expect(stored.map((d) => [d.id, d.supersededAt?.toISOString() ?? null])).toEqual([
      [first.draft.id, at(5).toISOString()],
      [second.draft.id, null],
    ]);
  });

  test("a save that leaves out a channel carries it over and an empty string clears it", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    await save(loman, input(biff, { ...email("Hello", "Body"), linkedinNote: "Hi Biff" }));

    const out = await save(
      loman,
      input(biff, { email: { body: "New body" }, linkedinNote: "", linkedinFollowup: "Ping" }),
      person,
      at(1),
    );

    expect(out.draft.channels).toEqual({
      email: { subject: "Hello", body: "New body" },
      linkedinNote: "",
      linkedinFollowup: "Ping",
    });
    const cleared = await save(loman, input(biff, { email: null }), person, at(2));
    expect(cleared.draft.channels).toEqual({
      email: { subject: "", body: "" },
      linkedinNote: "",
      linkedinFollowup: "Ping",
    });
  });

  test("saving the same channels and addressee again is unchanged and inserts nothing", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    const first = await save(loman, input(biff, email("Hello", "Body")));

    const again = await save(loman, input(biff, email("Hello", "Body")), person, at(1));
    const leftOut = await save(loman, input(undefined, {}), person, at(2));

    expect(again).toMatchObject({ unchanged: true, supersededId: null, draft: first.draft });
    expect(leftOut).toMatchObject({ unchanged: true, draft: first.draft });
    expect(await rows(loman)).toHaveLength(1);
  });

  test("the same text saved by another user is a new version with that author", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    await save(loman, input(biff, email("Hello", "Body")));
    const { user: happy } = await signIn("Happy Loman", "happy@loman.example");

    const out = await save(loman, input(biff, email("Hello", "Body")), {
      userId: happy.id,
      via: "web",
    });

    expect(out.unchanged).toBe(false);
    expect(out.draft.author).toEqual({ id: happy.id, name: "Happy Loman" });
  });

  test("a new version refreshes the lead and an unchanged save does not", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    const refresh = captureRefresh();
    try {
      await save(loman, input(biff, email("Hello", "Body")));
      const afterSave = refresh.messages.map((m) => m.subject);
      refresh.messages.length = 0;
      await save(loman, input(biff, email("Hello", "Body")), person, at(1));

      expect(afterSave).toEqual([`refresh.lead.${loman}`]);
      expect(refresh.messages).toEqual([]);
    } finally {
      refresh.restore();
    }
  });

  test("a draft for a service with no fit is stored with fit null", async () => {
    const loman = await lead();
    await service("audit", false);
    const biff = await contact(loman, "Biff Loman");

    const out = await save(loman, { ...input(biff, email("Hi", "")), serviceSlug: "audit" });

    expect(out.draft.fit).toBeNull();
    expect((await rows(loman)).map((d) => [d.fitId, d.fitSeq])).toEqual([[null, null]]);
  });

  test("the model is stored as the agent states it", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");

    const out = await save(loman, { ...input(biff, email("Hi", "")), model: "claude-opus" }, agent);

    expect(out.draft.model).toBe("claude-opus");
  });
});

describe("the addressee", () => {
  test("a first save without contactId takes the proposed addressee", async () => {
    const loman = await lead();
    const pentest = await service();
    await fit(loman, pentest);
    await contact(loman, "Biff Loman");
    const happy = await contact(loman, "Happy Loman", ["technical"], "happy@loman.example");
    await contact(loman, "Willy Loman", ["founder"], "willy@loman.example");

    const out = await save(loman, input(undefined, email("Hello", "Body")), agent);

    expect(out.draft.contact.id).toBe(happy);
  });

  test("a re-save without contactId keeps the current addressee after the proposal changed", async () => {
    const loman = await lead();
    const pentest = await service();
    await fit(loman, pentest);
    const biff = await contact(loman, "Biff Loman");
    const happy = await contact(loman, "Happy Loman");
    const first = await save(loman, input(undefined, email("Hello", "Body")), agent);
    await db.update(contacts).set({ email: "happy@loman.example" }).where(eq(contacts.id, happy));

    const second = await save(loman, input(undefined, email("Hello", "New body")), agent, at(1));

    expect(first.draft.contact.id).toBe(biff);
    expect(second.draft.contact.id).toBe(biff);
  });

  test("a save naming another contact moves the addressee", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    const happy = await contact(loman, "Happy Loman");
    await save(loman, input(biff, email("Hello", "Body")));

    const out = await save(loman, input(happy, {}), person, at(1));

    expect(out.unchanged).toBe(false);
    expect(out.draft.contact.id).toBe(happy);
    expect(out.draft.channels.email).toEqual({ subject: "Hello", body: "Body" });
  });

  test("a lead with no contacts and no contactId is no_contact", async () => {
    const loman = await lead();
    const pentest = await service();
    await fit(loman, pentest);

    const out = await saveDraft(db, loman, input(undefined, email("Hi", "")), agent, NOW);

    expect(out).toEqual({ error: "no_contact" });
    expect(await rows(loman)).toEqual([]);
  });

  test("a contact of another company is contact_not_of_lead", async () => {
    const loman = await lead();
    const wagner = await lead("wagner.example");
    await service();
    const howard = await contact(wagner, "Howard Wagner");

    expect(await saveDraft(db, loman, input(howard, email("Hi", "")), person, NOW)).toEqual({
      error: "contact_not_of_lead",
    });
    expect(await saveDraft(db, loman, input(UNKNOWN_ID, email("Hi", "")), person, NOW)).toEqual({
      error: "contact_not_of_lead",
    });
  });
});

describe("refusals", () => {
  test("channels over 65 536 bytes are too_large", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    await save(loman, input(biff, { linkedinNote: "ä".repeat(30_000) }));

    const out = await saveDraft(
      db,
      loman,
      input(biff, { linkedinFollowup: "x".repeat(6_000) }),
      person,
      at(1),
    );

    expect(out).toEqual({ error: "too_large", bytes: expect.any(Number) });
    if ("bytes" in out) expect(out.bytes).toBeGreaterThan(65_536);
    expect(await rows(loman)).toHaveLength(1);
  });

  test("an unknown lead or service is not_found naming which", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");

    expect(await saveDraft(db, UNKNOWN_ID, input(biff, {}), person, NOW)).toEqual({
      error: "not_found",
      what: "lead",
    });
    expect(
      await saveDraft(db, loman, { ...input(biff, {}), serviceSlug: "nope" }, person, NOW),
    ).toEqual({ error: "not_found", what: "service" });
  });

  test("a model over 100 characters is invalid naming model", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");

    const out = await saveDraft(
      db,
      loman,
      { ...input(biff, {}), model: "m".repeat(101) },
      agent,
      NOW,
    );

    expect(out).toMatchObject({ error: "invalid", issues: [{ path: ["model"] }] });
  });
});

describe("saves at once", () => {
  test("two identical saves at once insert one version", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    const held = await heldTransaction(db, (tx) => lockCompany(tx, loman));

    const first = saveDraft(db, loman, input(biff, email("Hello", "Body")), person, NOW);
    const second = saveDraft(db, loman, input(biff, email("Hello", "Body")), person, NOW);
    await lockWaits(db, 2, Promise.all([first, second]));
    held.release();
    await held.done;

    const outs = [await first, await second];
    expect(outs.map((o) => ("ok" in o ? o.unchanged : o.error)).toSorted()).toEqual([false, true]);
    expect(await rows(loman)).toHaveLength(1);
  });

  test("two different saves at once leave one current version and both versions kept", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    const held = await heldTransaction(db, (tx) => lockCompany(tx, loman));

    const first = saveDraft(db, loman, input(biff, email("From Linda", "Body")), person, NOW);
    const second = saveDraft(db, loman, input(biff, email("From an agent", "Body")), agent, NOW);
    await lockWaits(db, 2, Promise.all([first, second]));
    held.release();
    await held.done;

    const outs = [await first, await second];
    expect(outs.every((o) => "ok" in o && !o.unchanged)).toBe(true);
    const stored = await rows(loman);
    expect(stored).toHaveLength(2);
    expect(await current(loman)).toHaveLength(1);
    expect(stored[1]?.basedOnId).toBe(stored[0]?.id ?? "");
  });
});

describe("versions", () => {
  test("versions page newest first by seq", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    for (const [i, subject] of ["One", "Two", "Three"].entries()) {
      await save(loman, input(biff, email(subject, "")), person, at(i));
    }

    const first = await versions(db, loman, "pentest", "technical", undefined, 2);
    const rest = await versions(
      db,
      loman,
      "pentest",
      "technical",
      first.nextCursor ?? undefined,
      2,
    );

    expect(first.items.map((d) => d.channels.email.subject)).toEqual(["Three", "Two"]);
    expect(first.items.map((d) => d.supersededAt)).toEqual([null, at(2).toISOString()]);
    expect(rest).toMatchObject({ nextCursor: null });
    expect(rest.items.map((d) => d.channels.email.subject)).toEqual(["One"]);
  });

  test("a cursor from another slot is a bad cursor", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    await save(loman, input(biff, email("One", "")));
    await save(loman, input(biff, email("Two", "")), person, at(1));
    const page = await versions(db, loman, "pentest", "technical", undefined, 1);

    await expect(
      draftVersions(db, loman, "pentest", "founder", page.nextCursor ?? undefined, 1),
    ).rejects.toBeInstanceOf(BadCursorError);
  });

  test("deleting a never-activated service with three versions on a slot succeeds", async () => {
    const loman = await lead();
    await service("audit", false);
    const biff = await contact(loman, "Biff Loman");
    for (const [i, subject] of ["One", "Two", "Three"].entries()) {
      await save(
        loman,
        { ...input(biff, email(subject, "")), serviceSlug: "audit" },
        person,
        at(i),
      );
    }

    expect(await deleteService(db, "audit")).toEqual({ deleted: "Service audit" });
  });

  test("a save racing the delete of its service waits for it and answers not_found", async () => {
    const loman = await lead();
    await service("audit", false);
    const biff = await contact(loman, "Biff Loman");
    const draft = { ...input(biff, email("One", "")), serviceSlug: "audit" };
    await save(loman, draft);
    const held = await heldTransaction(db, (tx) =>
      tx.delete(services).where(eq(services.slug, "audit")),
    );

    const saving = saveDraft(db, loman, { ...draft, channels: email("Two", "") }, person, at(1));
    await lockWaits(db, 1, saving);
    held.release();
    await held.done;

    expect(await saving).toEqual({ error: "not_found", what: "service" });
    expect(await rows(loman)).toEqual([]);
  });
});

describe("REST", () => {
  test("a save answers 201 with the new version and 200 when unchanged", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    const post = () =>
      app.request(`/leads/${loman}/drafts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input(biff, email("Hello", "Body"))),
      });

    const created = await post();
    const again = await post();

    expect(created.status).toBe(201);
    const body = (await created.json()) as DraftSaveResult;
    expect(body).toMatchObject({ supersededId: null, unchanged: false, draft: { via: "web" } });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ unchanged: true, draft: { id: body.draft.id } });
  });

  test("refusals answer 400, 404, 409 and 413 with their codes", async () => {
    const loman = await lead();
    const wagner = await lead("wagner.example");
    await service();
    const biff = await contact(loman, "Biff Loman");
    const howard = await contact(wagner, "Howard Wagner");
    const post = (companyId: string, body: unknown) =>
      app.request(`/leads/${companyId}/drafts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const noContact = await post(loman, input(undefined, {}));
    const otherLead = await post(loman, input(howard, {}));
    const unknownService = await post(loman, { ...input(biff, {}), serviceSlug: "nope" });
    const tooLarge = await post(loman, input(biff, { linkedinNote: "x".repeat(70_000) }));
    const strayChannel = await post(loman, input(biff, { linkedin: "Hi" } as never));

    expect(noContact.status).toBe(400);
    expect([otherLead.status, await otherLead.json()]).toEqual([
      409,
      { error: "contact_not_of_lead" },
    ]);
    expect([unknownService.status, await unknownService.json()]).toEqual([
      404,
      { error: "not_found", what: "service" },
    ]);
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ error: "too_large" });
    expect(strayChannel.status).toBe(400);
  });

  test("versions list newest first and a bad cursor is 400", async () => {
    const loman = await lead();
    await service();
    const biff = await contact(loman, "Biff Loman");
    await save(loman, input(biff, email("One", "")));
    await save(loman, input(biff, email("Two", "")), person, at(1));

    const res = await app.request(
      `/leads/${loman}/drafts/versions?service=pentest&role=technical&limit=1`,
    );
    const page = (await res.json()) as DraftVersions;
    const bad = await app.request(
      `/leads/${loman}/drafts/versions?service=pentest&role=founder&cursor=${page.nextCursor}`,
    );
    const tooMany = await app.request(
      `/leads/${loman}/drafts/versions?service=pentest&role=technical&limit=21`,
    );

    expect(res.status).toBe(200);
    expect(page.items.map((d) => d.channels.email.subject)).toEqual(["Two"]);
    expect(bad.status).toBe(400);
    expect(tooMany.status).toBe(400);
  });

  test("versions of an unknown lead or service are 404 naming which", async () => {
    const loman = await lead();
    await service();

    const noLead = await app.request(
      `/leads/${UNKNOWN_ID}/drafts/versions?service=pentest&role=technical`,
    );
    const noService = await app.request(
      `/leads/${loman}/drafts/versions?service=nope&role=technical`,
    );
    const empty = await app.request(
      `/leads/${loman}/drafts/versions?service=pentest&role=technical`,
    );

    expect([noLead.status, await noLead.json()]).toEqual([
      404,
      { error: "not_found", what: "lead" },
    ]);
    expect([noService.status, await noService.json()]).toEqual([
      404,
      { error: "not_found", what: "service" },
    ]);
    expect([empty.status, await empty.json()]).toEqual([200, { items: [], nextCursor: null }]);
  });
});
