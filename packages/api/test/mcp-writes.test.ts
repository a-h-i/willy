import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactRole, ContactUrl } from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, contactNameKeys, contacts, drafts, leads, services } from "../src/db/schema";
import { saveContacts } from "../src/mcp/tools/contacts";
import { saveDrafts } from "../src/mcp/tools/drafts-write";
import { createMcpToken } from "../src/users/mcp-tokens";
import { ACTIVATED, captureLogs, captureRefresh, testApp } from "./helpers";
import { callTool, expectWithinBudget } from "./mcp-helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;

const NOW = new Date("2026-12-03T09:00:00.000Z");
const TOKEN_NAME = "Claude Code";
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";
const ABOUT = "https://loman.example/about";
const LINKEDIN = "https://www.linkedin.com/in/willy-loman";

let setup: Setup;
let db: Db;
let token: string;

beforeEach(async () => {
  setup = await testApp({ now: () => NOW });
  db = setup.db;
  const created = await createMcpToken(db, setup.user.id, TOKEN_NAME, NOW);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
});

const call = (name: string, args: Record<string, unknown>) =>
  callTool(setup.anon, token, name, args);

type Item = Record<string, unknown>;
const itemsOf = (body: Record<string, unknown>) => body.items as Item[];

/** A company with a lead in `new`. */
async function lead(domain: string) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: `Co ${domain}` })
    .returning();
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, status: "new", statusAt: NOW });
  return row.id;
}

async function service(slug = "pentest") {
  await db.insert(services).values({
    slug,
    name: `Service ${slug}`,
    pitch: "p",
    ...ACTIVATED,
  });
}

async function contact(
  companyId: string,
  name: string,
  values: { roleKinds?: ContactRole[]; urls?: ContactUrl[]; hidden?: boolean } = {},
) {
  const [row] = await db
    .insert(contacts)
    .values({
      companyId,
      name,
      nameKey: name.toLowerCase(),
      roleKinds: values.roleKinds ?? ["technical"],
      urls: values.urls ?? [],
      knownPersonally: (values.urls ?? []).length === 0,
      createdAt: NOW,
      updatedAt: NOW,
      ...(values.hidden ? { hiddenAt: NOW, hiddenBy: setup.user.id } : {}),
    })
    .returning({ id: contacts.id });
  if (!row) throw new Error("contact not created");
  await db
    .insert(contactNameKeys)
    .values({ companyId, nameKey: name.toLowerCase(), contactId: row.id });
  return row.id;
}

const draftItem = (leadId: string, contactId: string | undefined, channels: Item): Item => ({
  leadId,
  serviceSlug: "pentest",
  roleKind: "technical",
  ...(contactId ? { contactId } : {}),
  channels,
});

const email = (subject: string, body: string) => ({ email: { subject, body } });

const draftRows = (companyId: string) =>
  db.select().from(drafts).where(eq(drafts.companyId, companyId)).orderBy(drafts.seq);

describe("save_drafts", () => {
  test("three drafts for three leads save in one call with via the token's name", async () => {
    await service();
    const leadIds = ["one.example", "two.example", "three.example"];
    const companyIds = await Promise.all(leadIds.map(lead));
    const contactIds = await Promise.all(companyIds.map((id) => contact(id, "Biff Loman")));

    const result = await call("save_drafts", {
      items: leadIds.map((id, i) => draftItem(id, contactIds[i], email(`Hi ${i}`, "Body"))),
    });

    expect(result.isError).toBe(false);
    expectWithinBudget(result);
    const items = itemsOf(result.body);
    expect(items).toHaveLength(3);
    for (const [i, item] of items.entries()) {
      const [row] = await draftRows(companyIds[i] ?? "");
      expect(item).toEqual({
        ref: i,
        leadId: leadIds[i],
        serviceSlug: "pentest",
        roleKind: "technical",
        ok: true,
        draftId: row?.id,
        company: { name: `Co ${leadIds[i]}`, domain: leadIds[i] },
        service: { slug: "pentest", name: "Service pentest" },
        addressee: { id: contactIds[i], name: "Biff Loman" },
        supersededDraftId: null,
        unchanged: false,
        emailWords: 1,
      });
      expect(row?.via).toBe(TOKEN_NAME);
      expect(row?.authorId).toBe(setup.user.id);
      expect(row?.channels.email.subject).toBe(`Hi ${i}`);
    }
  });

  test("one bad item fails alone and the others save", async () => {
    await service();
    const one = await lead("one.example");
    const three = await lead("three.example");
    const [c1, c3] = [await contact(one, "Biff Loman"), await contact(three, "Happy Loman")];

    const result = await call("save_drafts", {
      items: [
        draftItem("one.example", c1, email("Hi", "Body")),
        draftItem("nobody.invalid", undefined, email("Hi", "Body")),
        { ...draftItem("three.example", c3, email("Hi", "Body")), serviceSlug: "no-such" },
        draftItem("three.example", c3, email("Hi", "Body")),
      ],
    });

    expect(result.isError).toBe(false);
    const items = itemsOf(result.body);
    expect(items.map((i) => i.ok)).toEqual([true, false, false, true]);
    expect(items[1]).toMatchObject({
      ref: 1,
      leadId: "nobody.invalid",
      serviceSlug: "pentest",
      roleKind: "technical",
      error: "not_found",
      hint: expect.stringContaining("get_ready_leads"),
    });
    expect(items[2]).toMatchObject({
      ref: 2,
      serviceSlug: "no-such",
      error: "not_found",
      hint: 'inactive services: get_offer {"includeInactive":true}',
    });
    expect(await draftRows(one)).toHaveLength(1);
    expect(await draftRows(three)).toHaveLength(1);
  });

  test("a near-miss lead id is refused with the close lead as a candidate, and no draft is saved", async () => {
    await service();
    const megacorp = await lead("megacorp.example");
    await contact(megacorp, "Biff Loman");

    const result = await call("save_drafts", {
      items: [draftItem("megacorp.com", undefined, email("Hi", "Body"))],
    });

    const [item] = itemsOf(result.body);
    expect(item).toMatchObject({ ok: false, error: "not_found", leadId: "megacorp.com" });
    const candidates = (item?.candidates ?? []) as { leadId: string }[];
    expect(candidates.map((c) => c.leadId)).toEqual([megacorp]);
    expect(await db.select().from(drafts)).toHaveLength(0);
  });

  test("an item whose save throws is an internal item error and the others save", async () => {
    await service();
    const one = await lead("one.example");
    const two = await lead("two.example");
    const [c1, c2] = [await contact(one, "Biff Loman"), await contact(two, "Happy Loman")];
    await db.execute(sql`
      CREATE FUNCTION test_refuse_draft() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused by test'; END $$`);
    await db.execute(sql`
      CREATE TRIGGER test_refuse_draft BEFORE INSERT ON drafts FOR EACH ROW
      WHEN (NEW.company_id = ${sql.raw(`'${one}'`)}) EXECUTE FUNCTION test_refuse_draft()`);
    try {
      const result = await call("save_drafts", {
        items: [
          draftItem("one.example", c1, email("Hi", "Body")),
          draftItem("two.example", c2, email("Hi", "Body")),
        ],
      });

      expect(result.isError).toBe(false);
      const [failed, saved] = itemsOf(result.body);
      expect(failed).toMatchObject({
        ref: 0,
        leadId: "one.example",
        ok: false,
        error: "internal",
        hint: "retry this item",
      });
      expect(saved).toMatchObject({ ref: 1, ok: true });
      expect(await draftRows(one)).toHaveLength(0);
      expect(await draftRows(two)).toHaveLength(1);
    } finally {
      await db.execute(sql`DROP TRIGGER test_refuse_draft ON drafts`);
      await db.execute(sql`DROP FUNCTION test_refuse_draft()`);
    }
  });

  test("a failed save logs ids and the cause, never the draft text or the contact's email", async () => {
    const logs = captureLogs();
    setup = await testApp({ now: () => NOW, logger: logs.logger });
    db = setup.db;
    const created = await createMcpToken(db, setup.user.id, TOKEN_NAME, NOW);
    if (created === "name_taken") throw new Error("token name taken");
    token = created.token;
    await service();
    const one = await lead("one.example");
    const biff = await contact(one, "Biff Loman");
    await db.execute(sql`
      CREATE FUNCTION test_refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused by test'; END $$`);
    await db.execute(sql`
      CREATE TRIGGER test_refuse_draft BEFORE INSERT ON drafts
      FOR EACH ROW EXECUTE FUNCTION test_refuse_write()`);
    await db.execute(sql`
      CREATE TRIGGER test_refuse_contact BEFORE UPDATE ON contacts
      FOR EACH ROW EXECUTE FUNCTION test_refuse_write()`);
    try {
      const drafted = await call("save_drafts", {
        items: [draftItem("one.example", biff, email("Hi", "MARKER-BODY-QZX"))],
      });
      const saved = await call("save_contacts", {
        items: [{ leadId: "one.example", contactId: biff, email: "marker-qzx@loman.example" }],
      });

      expect(itemsOf(drafted.body)[0]).toMatchObject({ error: "internal" });
      expect(itemsOf(saved.body)[0]).toMatchObject({ error: "internal" });
      const failures = logs.records().filter((r) => r.msg === "mcp item failed");
      expect(failures).toHaveLength(2);
      for (const failure of failures) {
        expect(failure).toMatchObject({ cause: "refused by test", code: "P0001", ref: 0 });
        expect(failure.companyId).toBe(one);
      }
      expect(logs.lines.join("\n")).not.toMatch(/qzx/i);
    } finally {
      await db.execute(sql`DROP TRIGGER test_refuse_draft ON drafts`);
      await db.execute(sql`DROP TRIGGER test_refuse_contact ON contacts`);
      await db.execute(sql`DROP FUNCTION test_refuse_write()`);
    }
  });

  test("a contact of another lead is contact_not_of_lead with the hint naming get_lead_context", async () => {
    await service();
    await lead("one.example");
    const other = await lead("other.example");
    const stranger = await contact(other, "Charley");

    const result = await call("save_drafts", {
      items: [draftItem("one.example", stranger, email("Hi", "Body"))],
    });

    expect(result.isError).toBe(false);
    expect(itemsOf(result.body)[0]).toMatchObject({
      ok: false,
      error: "contact_not_of_lead",
      hint: expect.stringContaining('get_lead_context {"leadIds":["one.example"]}'),
    });
  });

  test("a draft that leaves out LinkedIn channels carries them over", async () => {
    await service();
    const one = await lead("one.example");
    const biff = await contact(one, "Biff Loman");
    await call("save_drafts", {
      items: [
        draftItem("one.example", biff, {
          ...email("Hi", "Body"),
          linkedinNote: "Note",
          linkedinFollowup: "Follow-up",
        }),
      ],
    });

    const result = await call("save_drafts", {
      items: [draftItem("one.example", undefined, email("Hi again", "Body 2"))],
    });

    const [first, second] = await draftRows(one);
    expect(itemsOf(result.body)[0]).toMatchObject({
      ok: true,
      draftId: second?.id,
      supersededDraftId: first?.id,
      unchanged: false,
    });
    expect(second?.channels).toEqual({
      email: { subject: "Hi again", body: "Body 2" },
      linkedinNote: "Note",
      linkedinFollowup: "Follow-up",
    });
  });

  test("a re-save without contactId keeps the addressee and answers unchanged", async () => {
    await service();
    const one = await lead("one.example");
    await contact(one, "Biff Loman");
    const happy = await contact(one, "Happy Loman");
    const first = await call("save_drafts", {
      items: [draftItem("one.example", happy, email("Hi", "Body"))],
    });

    const again = await call("save_drafts", {
      items: [draftItem("one.example", undefined, email("Hi", "Body"))],
    });

    expect(itemsOf(again.body)[0]).toMatchObject({
      ok: true,
      draftId: itemsOf(first.body)[0]?.draftId,
      addressee: { id: happy, name: "Happy Loman" },
      supersededDraftId: null,
      unchanged: true,
    });
    expect(await draftRows(one)).toHaveLength(1);
  });

  test("no_contact's hint shows a save_contacts example", async () => {
    await service();
    await lead("one.example");

    const result = await call("save_drafts", {
      items: [draftItem("one.example", undefined, email("Hi", "Body"))],
    });

    const [item] = itemsOf(result.body);
    expect(item).toMatchObject({ ok: false, error: "no_contact" });
    expect(String(item?.message)).toContain("no contactId was given");
    expect(String(item?.hint)).toContain('save_contacts {"items":[{"leadId":"one.example"');
    expect(String(item?.hint)).toContain("contactId");
  });

  test("a saved draft refreshes its lead and an unchanged one does not", async () => {
    await service();
    const one = await lead("one.example");
    const biff = await contact(one, "Biff Loman");
    const refresh = captureRefresh();
    try {
      const items = [draftItem("one.example", biff, email("Hi", "Body"))];
      await call("save_drafts", { items });
      expect(refresh.messages).toHaveLength(1);
      await call("save_drafts", { items });
      expect(refresh.messages).toHaveLength(1);
    } finally {
      refresh.restore();
    }
  });

  test("more than 10 items is too_many", async () => {
    const items = Array.from({ length: 11 }, () =>
      draftItem("one.example", undefined, email("Hi", "Body")),
    );

    const result = await call("save_drafts", { items });

    expect(result.isError).toBe(true);
    expect(result.body.error).toBe("too_many");
    expect(String(result.body.hint)).toContain("split into calls of ≤ 10");
  });

  test("channels over 64 KB are too_large with the call that saves them again", async () => {
    await service();
    const contactId = await contact(await lead("two.example"), "Biff Loman");

    const result = await call("save_drafts", {
      items: [draftItem("two.example", contactId, email("Hi", "x".repeat(70_000)))],
    });

    const [item] = itemsOf(result.body);
    expect(item).toMatchObject({ ok: false, error: "too_large" });
    expect(String(item?.hint)).toStartWith(
      "channels are at most 64 KB; shorten them and save again: save_drafts {",
    );
  });

  test("an unknown channel is invalid naming it", async () => {
    const result = await call("save_drafts", {
      items: [draftItem("one.example", undefined, { linkedinMessage: "Hi" })],
    });

    expect(result.isError).toBe(true);
    expect(result.body.fields).toEqual([
      { field: "items[0].channels.linkedinMessage", message: "unknown field" },
    ]);
  });
});

describe("save_contacts", () => {
  const founderUrls: ContactUrl[] = [
    {
      url: ABOUT,
      sources: [{ source: "leader_signal", ref: "leader:1", seenAt: NOW.toISOString() }],
      verified: false,
    },
  ];

  test("save_contacts adds a LinkedIn URL to the founder, verified, kind linkedin, scrape blocked, earlier URLs kept", async () => {
    const loman = await lead("loman.example");
    const willy = await contact(loman, "Willy Loman", {
      roleKinds: ["founder"],
      urls: founderUrls,
    });

    const result = await call("save_contacts", {
      items: [{ leadId: "loman.example", contactId: willy, addUrls: [LINKEDIN] }],
    });

    expect(result.isError).toBe(false);
    expect(itemsOf(result.body)).toEqual([
      {
        ref: 0,
        leadId: "loman.example",
        ok: true,
        contactId: willy,
        name: "Willy Loman",
        company: { name: "Co loman.example", domain: "loman.example" },
        merged: false,
        unchanged: false,
        urls: [
          { url: ABOUT, kind: "company_site", verified: false, scrape: "allowed" },
          {
            url: "https://linkedin.com/in/willy-loman",
            kind: "linkedin",
            verified: true,
            scrape: "blocked",
          },
        ],
      },
    ]);
    const [row] = await db.select().from(contacts).where(eq(contacts.id, willy));
    expect(row?.urls[1]?.sources).toEqual([
      { source: "assistant", ref: TOKEN_NAME, by: setup.user.id, seenAt: NOW.toISOString() },
    ]);
  });

  test("save_contacts by name merges into the visible contact and a repeat is unchanged", async () => {
    const loman = await lead("loman.example");
    const willy = await contact(loman, "Willy Loman", { urls: founderUrls });
    const items = [{ leadId: "loman.example", name: "Willy Loman", addUrls: [LINKEDIN] }];

    const first = await call("save_contacts", { items });
    const again = await call("save_contacts", { items });

    expect(itemsOf(first.body)[0]).toMatchObject({ contactId: willy, merged: true });
    expect(itemsOf(again.body)[0]).toMatchObject({
      contactId: willy,
      merged: false,
      unchanged: true,
    });
  });

  test("save_contacts matching a hidden contact is contact_hidden with ask the user", async () => {
    const loman = await lead("loman.example");
    const hidden = await contact(loman, "Charley", { urls: founderUrls, hidden: true });

    const result = await call("save_contacts", {
      items: [{ leadId: "loman.example", name: "Charley", addUrls: [LINKEDIN] }],
    });

    expect(result.isError).toBe(false);
    expect(itemsOf(result.body)[0]).toMatchObject({
      ref: 0,
      leadId: "loman.example",
      ok: false,
      error: "contact_hidden",
      contactId: hidden,
      hint: "a team member hid this person; ask the user",
    });
  });

  test("save_contacts with urls instead of addUrls is invalid naming urls", async () => {
    const result = await call("save_contacts", {
      items: [{ leadId: "loman.example", name: "Willy Loman", urls: [LINKEDIN] }],
    });

    expect(result.isError).toBe(true);
    expect(result.body.error).toBe("invalid");
    expect(result.body.fields).toEqual([
      { field: "items[0].urls", message: "unknown field; use addUrls / removeUrls" },
    ]);
  });

  test("save_contacts without name or contactId is invalid naming name", async () => {
    await lead("loman.example");

    const result = await call("save_contacts", {
      items: [{ leadId: "loman.example", addUrls: [LINKEDIN] }],
    });

    expect(result.isError).toBe(false);
    expect(itemsOf(result.body)[0]).toMatchObject({
      ref: 0,
      ok: false,
      error: "invalid",
      fields: [{ field: "name", message: "name is required without contactId" }],
      hint: expect.stringContaining("save_contacts"),
    });
  });

  test("a new contact without a URL is contact_needs_url and an unknown lead is not_found", async () => {
    await lead("loman.example");

    const result = await call("save_contacts", {
      items: [
        { leadId: "loman.example", name: "Ben" },
        { leadId: "nobody.invalid", name: "Ben", knownPersonally: true },
        { leadId: "loman.example", contactId: UNKNOWN_ID, title: "CEO" },
      ],
    });

    const items = itemsOf(result.body);
    expect(items[0]).toMatchObject({ error: "contact_needs_url" });
    expect(items[1]).toMatchObject({
      error: "not_found",
      hint: expect.stringContaining("get_ready_leads"),
    });
    expect(items[2]).toMatchObject({
      error: "not_found",
      hint: expect.stringContaining('get_lead_context {"leadIds":["loman.example"]}'),
    });
  });

  test("contact_needs_url's hint shows the call that adds a URL", async () => {
    await lead("loman.example");

    const result = await call("save_contacts", {
      items: [{ leadId: "loman.example", name: "Ben" }],
    });

    expect(itemsOf(result.body)[0]?.hint).toBe(
      'add at least one URL where you found the person, or knownPersonally: true: save_contacts {"items":[{"leadId":"loman.example","name":"…","addUrls":["…"]}]}',
    );
  });

  test("the example in an invalid contact's hint passes the tool's own schema", async () => {
    await lead("loman.example");

    const result = await call("save_contacts", {
      items: [{ leadId: "loman.example", addUrls: [LINKEDIN] }],
    });

    const hint = String(itemsOf(result.body)[0]?.hint);
    const example = JSON.parse(
      hint.slice(hint.indexOf("save_contacts ") + "save_contacts ".length),
    );
    expect(saveContacts.input.safeParse(example).success).toBe(true);
  });

  test("a rename onto another contact's name is contact_name_taken naming that contact", async () => {
    const loman = await lead("loman.example");
    const willy = await contact(loman, "Willy Loman", { urls: founderUrls });
    const biff = await contact(loman, "Biff Loman", { urls: founderUrls });

    const result = await call("save_contacts", {
      items: [{ leadId: "loman.example", contactId: biff, name: "Willy Loman" }],
    });

    expect(itemsOf(result.body)[0]).toMatchObject({
      error: "contact_name_taken",
      contactId: willy,
      hint: expect.stringContaining(`"contactId":"${willy}"`),
    });
  });

  test("more than 10 items is too_many", async () => {
    const items = Array.from({ length: 11 }, () => ({ leadId: "loman.example", name: "Ben" }));

    const result = await call("save_contacts", { items });

    expect(result.isError).toBe(true);
    expect(result.body.error).toBe("too_many");
  });
});

describe("save_drafts after the assistant's own contact changes", () => {
  test("a draft saved for an assistant-added contact makes them the slot's addressee, and a re-save without contactId reaches them", async () => {
    await service();
    const acme = await lead("acme.example");

    const added = await call("save_contacts", {
      items: [{ leadId: "acme.example", name: "Ada Cto", title: "CTO", addUrls: [LINKEDIN] }],
    });
    const adaId = itemsOf(added.body)[0]?.contactId as string;
    await call("save_drafts", {
      items: [draftItem("acme.example", adaId, email("Hi", "Body"))],
    });
    const context = await call("get_lead_context", { leadIds: ["acme.example"] });
    const slots = (context.body.leads as { slots: { suggested: Item[] } }[])[0]?.slots.suggested;
    expect(slots?.[0]).toMatchObject({
      roleKind: "technical",
      addressee: { id: adaId, name: "Ada Cto" },
    });

    const saved = await call("save_drafts", {
      items: [draftItem("acme.example", undefined, email("Hi", "Other body"))],
    });

    expect(itemsOf(saved.body)[0]).toMatchObject({
      ok: true,
      addressee: { id: adaId, name: "Ada Cto" },
    });
    const rows = await draftRows(acme);
    expect(rows.at(-1)?.contactId).toBe(adaId);
  });

  test("a re-save without contactId after the addressee was hidden is contact_hidden and saves nothing", async () => {
    await service();
    const one = await lead("one.example");
    const biff = await contact(one, "Biff Loman");
    await call("save_drafts", { items: [draftItem("one.example", biff, email("Hi", "Body"))] });
    await db
      .update(contacts)
      .set({ hiddenAt: NOW, hiddenBy: setup.user.id })
      .where(eq(contacts.id, biff));

    const again = await call("save_drafts", {
      items: [draftItem("one.example", undefined, email("Hi", "Other body"))],
    });

    const [item] = itemsOf(again.body);
    expect(item).toMatchObject({ ok: false, error: "contact_hidden", contactId: biff });
    expect(String(item?.hint)).toContain("pass contactId of a visible contact: get_lead_context");
    expect(await draftRows(one)).toHaveLength(1);
  });
});

describe("the not_found hint's example", () => {
  const exampleOf = (hint: string, tool: string) =>
    JSON.parse(hint.slice(hint.indexOf(`${tool} {`) + tool.length + 1));

  test("on save_drafts and save_contacts is a call the tool's own schema accepts", async () => {
    await service();
    await lead("megacorp.example");

    const drafted = await call("save_drafts", {
      items: [draftItem("megacorp.com", undefined, email("Hi", "Body"))],
    });
    const contacted = await call("save_contacts", {
      items: [{ leadId: "megacorp.com", name: "Ben", addUrls: [LINKEDIN] }],
    });

    const draftHint = String(itemsOf(drafted.body)[0]?.hint);
    const contactHint = String(itemsOf(contacted.body)[0]?.hint);
    expect(saveDrafts.input.safeParse(exampleOf(draftHint, "save_drafts")).success).toBe(true);
    expect(saveContacts.input.safeParse(exampleOf(contactHint, "save_contacts")).success).toBe(
      true,
    );
  });
});
