import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactSave, FACTS_TIERS } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { eq } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import { listContacts } from "../src/contacts/read";
import { hideContact, markUrlVerified, saveContact, unhideContact } from "../src/contacts/save";
import type { Db } from "../src/db/client";
import { companies, contacts } from "../src/db/schema";
import { putResult } from "../src/flows/results";
import { noIssues } from "../src/issues/record";
import type { Actor } from "../src/offer/actor";
import { reevaluateRound } from "../src/reevaluation/loop";
import { requestReevaluation } from "../src/reevaluation/mark";
import { reevaluateCompany } from "../src/reevaluation/pass";
import { captureRefresh, drainReevaluations, heldTransaction, lockWaits, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const ABOUT = "https://loman.example/about";
const TEAM = "https://loman.example/team";
const BLOG = "https://blog.example/willy";
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";

let app: App;
let db: Db;
let person: Actor;
let agent: Actor;

beforeEach(async () => {
  const made = await testApp({ now: () => NOW });
  ({ app, db } = made);
  const { user } = made;
  person = { userId: user.id, via: "web" };
  agent = { userId: user.id, via: "Claude Desktop" };
});

async function company(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  return row.id;
}

const leader = (name: string, urls: string[]) => ({
  kind: "leader" as const,
  value: { name, role: "ceo" as const },
  sources: urls.map((url) => ({ url })),
  jobId: null,
});

/** Lands one facts tier with these leaders and marks the company for its re-evaluation pass. */
async function landFacts(
  companyId: string,
  tier: (typeof FACTS_TIERS)[number],
  leaders: ReturnType<typeof leader>[],
  now: Date,
) {
  await db.transaction(async (tx) => {
    await putResult(tx, companyId, tier, { findings: leaders }, null, now);
    await requestReevaluation(tx, companyId, now, { merge: true });
  });
}

async function land(
  companyId: string,
  tier: (typeof FACTS_TIERS)[number],
  leaders: ReturnType<typeof leader>[],
  now: Date,
) {
  await landFacts(companyId, tier, leaders, now);
  await drainReevaluations(db, now);
}

async function save(companyId: string, input: ContactSave, actor = person, now = NOW) {
  const out = await saveContact(db, companyId, input, actor, now);
  if (!("ok" in out)) throw new Error(`save refused: ${JSON.stringify(out)}`);
  return out;
}

async function row(id: string) {
  const [found] = await db.select().from(contacts).where(eq(contacts.id, id));
  if (!found) throw new Error("contact not found");
  return found;
}

const visibleUrls = async (id: string) =>
  (await row(id)).urls.filter((u) => !u.removedAt).map((u) => u.url);

describe("saving contacts", () => {
  test("a person adds a contact with a URL, verified with their badge", async () => {
    const loman = await company();

    const out = await save(loman, {
      name: "Willy Loman",
      title: "Founder",
      addUrls: ["https://www.Loman.example/about/"],
    });

    expect([out.created, out.merged, out.unchanged]).toEqual([true, false, false]);
    expect(out.contact).toMatchObject({
      name: "Willy Loman",
      title: "Founder",
      roleKinds: ["founder"],
      knownPersonally: false,
      updatedAt: NOW.toISOString(),
    });
    expect(out.contact.urls).toEqual([
      {
        url: ABOUT,
        kind: "company_site",
        scrape: "allowed",
        verified: true,
        sources: [{ source: "user", label: "Linda Loman", seenAt: NOW.toISOString() }],
      },
    ]);
    expect((await row(out.contact.id)).userFields).toEqual(["title"]);
  });

  test("a contact without URL or knownPersonally is contact_needs_url", async () => {
    const loman = await company();

    const out = await saveContact(db, loman, { name: "Biff Loman" }, person, NOW);
    const known = await save(loman, { name: "Biff Loman", knownPersonally: true });

    expect(out).toEqual({ error: "contact_needs_url" });
    expect(known.contact.knownPersonally).toBe(true);
    expect(known.contact.urls).toEqual([]);
  });

  test("a save without contactId whose name matches a visible contact merges into it", async () => {
    const loman = await company();
    await land(loman, "wikidata", [leader("Willy Loman", [ABOUT])], NOW);
    const [stored] = await db.select().from(contacts);

    const out = await save(loman, { name: "willy  LOMAN", addUrls: [TEAM] }, person, at(1));

    expect([out.created, out.merged, out.unchanged]).toEqual([false, true, false]);
    expect([out.contact.id, out.contact.name]).toEqual([stored?.id as string, "Willy Loman"]);
    expect(out.contact.urls.map((u) => [u.url, u.verified])).toEqual([
      [ABOUT, false],
      [TEAM, true],
    ]);
    expect(await db.select().from(contacts)).toHaveLength(1);
  });

  test("a save matching a hidden contact is contact_hidden", async () => {
    const loman = await company();
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });
    await hideContact(db, willy.contact.id, person, at(1));

    const out = await saveContact(
      db,
      loman,
      { name: "Willy Loman", addUrls: [TEAM] },
      agent,
      at(2),
    );

    expect(out).toEqual({ error: "contact_hidden", contactId: willy.contact.id });
    expect(await visibleUrls(willy.contact.id)).toEqual([ABOUT]);
  });

  test("a rename onto another contact's name is contact_name_taken naming that contact", async () => {
    const loman = await company();
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });
    const biff = await save(loman, { name: "Biff Loman", addUrls: [TEAM] });

    const out = await saveContact(
      db,
      loman,
      { contactId: biff.contact.id, name: "Willy  Loman" },
      person,
      at(1),
    );
    const res = await app.request(`/contacts/${biff.contact.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "willy loman" }),
    });

    expect(out).toEqual({ error: "contact_name_taken", contactId: willy.contact.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "contact_name_taken", contactId: willy.contact.id });
    expect((await row(biff.contact.id)).name).toBe("Biff Loman");
  });

  test("two URL adds to one contact at once both land", async () => {
    const loman = await company();
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });
    const held = await heldTransaction(db, (tx) => lockCompany(tx, loman));

    const first = saveContact(
      db,
      loman,
      { contactId: willy.contact.id, addUrls: [TEAM] },
      person,
      at(1),
    );
    const second = saveContact(db, loman, { name: "Willy Loman", addUrls: [BLOG] }, agent, at(1));
    await lockWaits(db, 2, Promise.all([first, second]));
    held.release();
    await held.done;

    expect(["ok" in (await first), "ok" in (await second)]).toEqual([true, true]);
    expect((await visibleUrls(willy.contact.id)).toSorted()).toEqual([BLOG, ABOUT, TEAM]);
  });

  test("a removal and a facts merge at once: the URL stays removed", async () => {
    const loman = await company();
    await land(loman, "wikidata", [leader("Willy Loman", [ABOUT, TEAM])], NOW);
    const [willy] = await db.select().from(contacts);
    if (!willy) throw new Error("no contact");
    await landFacts(loman, "wikidata", [leader("Willy Loman", [TEAM, BLOG])], at(1));
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let merged = () => {};
    const merging = new Promise<void>((resolve) => {
      merged = resolve;
    });
    const round = reevaluateRound(
      db,
      at(1),
      { logger: silentLogger, issues: noIssues },
      async (tx, id, now, ctx) => {
        await reevaluateCompany(tx, id, now, ctx);
        merged();
        await gate;
      },
    );
    await merging;

    const removal = saveContact(
      db,
      loman,
      { contactId: willy.id, removeUrls: [TEAM] },
      person,
      at(2),
    );
    await lockWaits(db, 1, removal);
    release();
    await round;

    expect("ok" in (await removal)).toBe(true);
    expect(await visibleUrls(willy.id)).toEqual([ABOUT, BLOG]);
    expect((await row(willy.id)).urls.find((u) => u.url === TEAM)).toMatchObject({
      removedAt: at(2).toISOString(),
      removedBy: person.userId,
    });
  });

  test("a removed URL is not re-added by the next facts merge", async () => {
    const loman = await company();
    await land(loman, "wikidata", [leader("Willy Loman", [ABOUT, TEAM])], NOW);
    const [willy] = await db.select().from(contacts);
    if (!willy) throw new Error("no contact");
    await save(loman, { contactId: willy.id, removeUrls: [`${TEAM}/`] }, person, at(1));

    await land(loman, "wikidata", [leader("Willy Loman", [TEAM, BLOG])], at(2));

    expect(await visibleUrls(willy.id)).toEqual([ABOUT, BLOG]);
  });

  test("adding a removed URL again restores it", async () => {
    const loman = await company();
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT, TEAM] });
    await save(loman, { contactId: willy.contact.id, removeUrls: [TEAM] }, person, at(1));

    const out = await save(loman, { contactId: willy.contact.id, addUrls: [TEAM] }, person, at(2));

    expect(out.unchanged).toBe(false);
    expect(out.contact.urls.map((u) => u.url)).toEqual([ABOUT, TEAM]);
    const team = (await row(willy.contact.id)).urls.find((u) => u.url === TEAM);
    expect(team?.removedAt).toBeUndefined();
    expect(team?.removedBy).toBeUndefined();
  });

  test("removing the last URL of a contact not known personally is contact_needs_url", async () => {
    const loman = await company();
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });

    const out = await saveContact(
      db,
      loman,
      { contactId: willy.contact.id, removeUrls: [ABOUT] },
      person,
      at(1),
    );
    const known = await save(
      loman,
      { contactId: willy.contact.id, removeUrls: [ABOUT], knownPersonally: true },
      person,
      at(2),
    );

    expect(out).toEqual({ error: "contact_needs_url" });
    expect(known.contact.urls).toEqual([]);
  });

  test("an assistant save badges its URLs with the token name and marks them verified", async () => {
    const loman = await company();

    const out = await save(
      loman,
      { name: "Happy Loman", email: "happy@loman.example", addUrls: [BLOG] },
      agent,
    );

    expect(out.contact.urls).toEqual([
      {
        url: BLOG,
        kind: "other",
        scrape: "allowed",
        verified: true,
        sources: [{ source: "assistant", label: "Claude Desktop", seenAt: NOW.toISOString() }],
      },
    ]);
    expect([out.contact.email, out.contact.emailSource]).toEqual([
      "happy@loman.example",
      "assistant",
    ]);
    expect((await row(out.contact.id)).urls[0]?.sources[0]).toEqual({
      source: "assistant",
      ref: "Claude Desktop",
      by: agent.userId,
      seenAt: NOW.toISOString(),
    });
  });

  test("a LinkedIn URL is stored with kind linkedin and scrape blocked", async () => {
    const loman = await company();

    const out = await save(loman, {
      name: "Willy Loman",
      addUrls: ["https://www.linkedin.com/in/willy-loman/?utm_source=share"],
    });

    expect(out.contact.urls.map(({ url, kind, scrape }) => ({ url, kind, scrape }))).toEqual([
      { url: "https://linkedin.com/in/willy-loman", kind: "linkedin", scrape: "blocked" },
    ]);
  });

  test("saving the same fields again is unchanged", async () => {
    const loman = await company();
    const fields: ContactSave = {
      name: "Willy Loman",
      title: "Traveling salesman",
      roleKinds: ["sales", "founder"],
      email: "willy@loman.example",
      addUrls: [ABOUT],
      knownPersonally: true,
    };
    const first = await save(loman, fields);

    const again = await save(loman, fields, person, at(5));
    const byId = await save(loman, { ...fields, contactId: first.contact.id }, person, at(6));
    const removedAgain = await save(
      loman,
      { contactId: first.contact.id, removeUrls: [BLOG] },
      person,
      at(7),
    );

    expect([again.unchanged, again.merged, again.created]).toEqual([true, false, false]);
    expect([byId.unchanged, removedAgain.unchanged]).toEqual([true, true]);
    expect(again.contact.updatedAt).toBe(NOW.toISOString());
    expect((await row(first.contact.id)).updatedAt).toEqual(NOW);
  });

  test("hiding twice is unchanged the second time and unhide brings the contact back", async () => {
    const loman = await company();
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });

    const hidden = await hideContact(db, willy.contact.id, person, at(1));
    const again = await hideContact(db, willy.contact.id, person, at(2));
    const whileHidden = await listContacts(db, loman, at(2));
    const shown = await unhideContact(db, willy.contact.id, person, at(3));
    const shownAgain = await unhideContact(db, willy.contact.id, person, at(4));

    expect([hidden, again]).toEqual([
      { ok: true, unchanged: false },
      { ok: true, unchanged: true },
    ]);
    expect(whileHidden?.contacts).toEqual([]);
    expect(whileHidden?.hidden.map((h) => [h.id, h.hiddenAt])).toEqual([
      [willy.contact.id, at(1).toISOString()],
    ]);
    expect([shown, shownAgain]).toEqual([
      { ok: true, unchanged: false },
      { ok: true, unchanged: true },
    ]);
    expect((await listContacts(db, loman, at(4)))?.contacts.map((c) => c.id)).toEqual([
      willy.contact.id,
    ]);
    expect(await hideContact(db, UNKNOWN_ID, person, at(5))).toEqual({ error: "not_found" });
  });

  test("hiding a contact leaves its updatedAt", async () => {
    const loman = await company();
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });

    await hideContact(db, willy.contact.id, person, at(10));
    const hidden = await row(willy.contact.id);
    await unhideContact(db, willy.contact.id, person, at(20));

    expect([hidden.hiddenAt, hidden.hiddenBy, hidden.updatedAt]).toEqual([
      at(10),
      person.userId,
      NOW,
    ]);
    expect((await row(willy.contact.id)).updatedAt).toEqual(NOW);
  });

  test("a contact id of another company is contact_not_of_lead", async () => {
    const loman = await company();
    const wagner = await company("wagner.example");
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });

    const out = await saveContact(
      db,
      wagner,
      { contactId: willy.contact.id, title: "Salesman" },
      person,
      at(1),
    );

    expect(out).toEqual({ error: "contact_not_of_lead" });
    expect((await row(willy.contact.id)).title).toBeNull();
  });

  test("a URL a person marks verified is verified once", async () => {
    const loman = await company();
    await land(loman, "wikidata", [leader("Willy Loman", [ABOUT])], NOW);
    const [willy] = await db.select().from(contacts);
    if (!willy) throw new Error("no contact");

    const first = await markUrlVerified(db, willy.id, `${ABOUT}/`, person, at(1));
    const again = await markUrlVerified(db, willy.id, ABOUT, person, at(2));
    const absent = await markUrlVerified(db, willy.id, TEAM, person, at(3));

    expect([first, again, absent]).toEqual([
      { ok: true, unchanged: false },
      { ok: true, unchanged: true },
      { error: "not_found" },
    ]);
    expect((await row(willy.id)).urls[0]).toMatchObject({
      verified: true,
      sources: [
        { source: "leader_signal" },
        { source: "user", by: person.userId, seenAt: at(1).toISOString() },
      ],
    });
  });

  test("an agent adding a URL the leader merge found verifies it with the agent's badge", async () => {
    const loman = await company();
    await land(loman, "wikidata", [leader("Willy Loman", [ABOUT])], NOW);

    const out = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] }, agent, at(1));

    expect(out.merged).toBe(true);
    expect(out.contact.urls.map((u) => [u.url, u.verified, u.sources.map((s) => s.label)])).toEqual(
      [[ABOUT, true, ["leader fact", "Claude Desktop"]]],
    );
  });

  test("a renamed contact is still matched by its earlier name", async () => {
    const loman = await company();
    await land(loman, "wikidata", [leader("Willy Loman", [ABOUT])], NOW);
    const [willy] = await db.select().from(contacts);
    if (!willy) throw new Error("no contact");
    await save(loman, { contactId: willy.id, name: "William Loman" }, person, at(1));

    await land(loman, "wikidata", [leader("Willy Loman", [ABOUT, TEAM])], at(2));
    const byOldName = await save(loman, { name: "willy loman", addUrls: [BLOG] }, agent, at(3));

    const rows = await db.select().from(contacts);
    expect(rows.map((c) => [c.id, c.name])).toEqual([[willy.id, "William Loman"]]);
    expect(byOldName.contact.id).toBe(willy.id);
    expect(await visibleUrls(willy.id)).toEqual([ABOUT, TEAM, BLOG]);
  });

  test("a rename onto another contact's earlier name is contact_name_taken", async () => {
    const loman = await company();
    const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });
    const biff = await save(loman, { name: "Biff Loman", addUrls: [TEAM] });
    await save(loman, { contactId: willy.contact.id, name: "William Loman" }, person, at(1));

    const out = await saveContact(
      db,
      loman,
      { contactId: biff.contact.id, name: "Willy Loman" },
      person,
      at(2),
    );
    const back = await save(
      loman,
      { contactId: willy.contact.id, name: "Willy Loman" },
      person,
      at(3),
    );

    expect(out).toEqual({ error: "contact_name_taken", contactId: willy.contact.id });
    expect(back.contact.name).toBe("Willy Loman");
  });

  test("more than 20 visible URLs is invalid naming addUrls", async () => {
    const loman = await company();
    const urls = Array.from({ length: 20 }, (_, i) => `https://loman.example/p/${i}`);
    const willy = await save(loman, { name: "Willy Loman", addUrls: urls });

    const out = await saveContact(
      db,
      loman,
      { contactId: willy.contact.id, addUrls: [TEAM] },
      person,
      at(1),
    );

    expect(out).toMatchObject({ error: "invalid", issues: [{ path: ["addUrls"] }] });
  });
});

describe("live refresh", () => {
  test("a save, URL operation or hide that changes the contact refreshes the lead and one that changes nothing does not", async () => {
    const loman = await company();
    const refresh = captureRefresh();
    const subjects = () => refresh.messages.splice(0).map((m) => m.subject);
    const lead = [`refresh.lead.${loman}`];
    try {
      const willy = await save(loman, { name: "Willy Loman", addUrls: [ABOUT] });
      expect(subjects()).toEqual(lead);
      await save(loman, { contactId: willy.contact.id, addUrls: [ABOUT] }, person, at(1));
      expect(subjects()).toEqual([]);
      await save(loman, { contactId: willy.contact.id, addUrls: [TEAM] }, person, at(2));
      expect(subjects()).toEqual(lead);
      await markUrlVerified(db, willy.contact.id, TEAM, person, at(3));
      expect(subjects()).toEqual([]);
      await markUrlVerified(db, willy.contact.id, TEAM, agent, at(3));
      expect(subjects()).toEqual(lead);
      await hideContact(db, willy.contact.id, person, at(4));
      expect(subjects()).toEqual(lead);
      await hideContact(db, willy.contact.id, person, at(5));
      expect(subjects()).toEqual([]);
      await unhideContact(db, willy.contact.id, person, at(6));
      expect(subjects()).toEqual(lead);
    } finally {
      refresh.restore();
    }
  });
});

describe("contact routes", () => {
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("a contact is created over REST, then merged, and its company must exist", async () => {
    const loman = await company();

    const created = await post(`/leads/${loman}/contacts`, {
      name: "Willy Loman",
      addUrls: [ABOUT],
    });
    const merged = await post(`/leads/${loman}/contacts`, { name: "Willy Loman", addUrls: [TEAM] });
    const unknown = await post(`/leads/${UNKNOWN_ID}/contacts`, {
      name: "Willy Loman",
      addUrls: [ABOUT],
    });
    const needsUrl = await post(`/leads/${loman}/contacts`, { name: "Biff Loman" });
    const invalid = await post(`/leads/${loman}/contacts`, { addUrls: ["ftp://loman.example"] });

    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ created: true, merged: false });
    expect(merged.status).toBe(200);
    expect(await merged.json()).toMatchObject({ created: false, merged: true });
    expect(unknown.status).toBe(404);
    expect(needsUrl.status).toBe(409);
    expect(await needsUrl.json()).toEqual({ error: "contact_needs_url" });
    expect(invalid.status).toBe(400);
  });

  test("a contact is edited, verified, hidden and unhidden over REST", async () => {
    const loman = await company();
    await land(loman, "wikidata", [leader("Willy Loman", [ABOUT])], NOW);
    const [willy] = await db.select().from(contacts);
    if (!willy) throw new Error("no contact");

    const edited = await app.request(`/contacts/${willy.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Salesman", email: "willy@loman.example" }),
    });
    const verified = await post(`/contacts/${willy.id}/urls/verify`, { url: ABOUT });
    const unknownUrl = await post(`/contacts/${willy.id}/urls/verify`, { url: TEAM });
    const hidden = await post(`/contacts/${willy.id}/hide`, {});
    const unhidden = await post(`/contacts/${willy.id}/unhide`, {});
    const missing = await app.request(`/contacts/${UNKNOWN_ID}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Salesman" }),
    });

    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({
      contact: { title: "Salesman", email: "willy@loman.example", emailSource: "user" },
      unchanged: false,
    });
    expect([verified.status, unknownUrl.status, hidden.status, unhidden.status]).toEqual([
      200, 404, 200, 200,
    ]);
    expect(await hidden.json()).toEqual({ unchanged: false });
    expect(missing.status).toBe(404);
    expect((await row(willy.id)).userFields.toSorted()).toEqual(["email", "title"]);
  });
});
