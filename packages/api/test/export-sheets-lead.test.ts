import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactUrl } from "@willy/shared";
import { eq } from "drizzle-orm";
import { hideContact } from "../src/contacts/save";
import type { Db } from "../src/db/client";
import { attachments, contacts, drafts } from "../src/db/schema";
import { createEntry } from "../src/entries/write";
import { readExport } from "../src/export/read";
import { leadSheets } from "../src/export/sheets-lead";
import { TRUNCATED } from "../src/export/workbook";
import { testApp } from "./helpers";
import { seedOrdinaryLead } from "./mcp-helpers";

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
const NOW = new Date("2026-12-03T10:00:00.000Z");

beforeEach(async () => {
  setup = await testApp({ now: () => NOW });
  db = setup.db;
});

type Row = Record<string, string | number | boolean | null>;

async function sheetRows(name: string): Promise<Row[]> {
  const sheets = leadSheets(await readExport(db, { cutoff: 50 }));
  const sheet = sheets.find((s) => s.name === name);
  if (!sheet) throw new Error(`no sheet ${name}`);
  return sheet.rows.map((row) =>
    Object.fromEntries(sheet.columns.map((c, i) => [c.name, row[i] ?? null])),
  );
}

describe("leadSheets", () => {
  test("every sheet starts with the lead columns, in order", async () => {
    await seedOrdinaryLead(db);
    const sheets = leadSheets(await readExport(db, { cutoff: 50 }));
    expect(sheets.map((s) => s.name)).toEqual([
      "Contacts",
      "Contact URL sources",
      "Drafts",
      "Draft outdated reasons",
      "Notes",
      "Attachments",
    ]);
    for (const s of sheets)
      expect(s.columns.slice(0, 2).map((c) => c.name)).toEqual(["lead_id", "lead_name"]);
  });

  test("one row per contact URL and one per drafted channel", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    const people = await db.select().from(contacts).where(eq(contacts.companyId, companyId));
    const [withUrls, ...rest] = people;
    const urls: ContactUrl[] = [
      {
        url: "https://linkedin.com/in/a",
        verified: true,
        sources: [
          { source: "leader_signal", ref: "leader:a", seenAt: "2026-12-01T00:00:00.000Z" },
          { source: "user", by: setup.user.id, seenAt: "2026-12-02T00:00:00.000Z" },
        ],
      },
      { url: "https://github.com/a", verified: false, sources: [] },
    ];
    await db
      .update(contacts)
      .set({ urls })
      .where(eq(contacts.id, withUrls?.id as string));

    const rows = await sheetRows("Contacts");
    expect(
      rows
        .filter((r) => r.contact_id === withUrls?.id)
        .map((r) => [r.url, r.url_kind, r.url_verified]),
    ).toEqual([
      ["https://linkedin.com/in/a", "linkedin", true],
      ["https://github.com/a", "github", false],
    ]);
    for (const other of rest) {
      const own = rows.filter((r) => r.contact_id === other.id);
      expect(own).toHaveLength(1);
      expect(own[0]?.url).toBeNull();
    }
    const badges = await sheetRows("Contact URL sources");
    expect(badges.filter((r) => r.contact_id === withUrls?.id)).toHaveLength(2);
    expect(badges.map((r) => r.source)).toContain("leader_signal");

    const [draft] = await db.select().from(drafts).where(eq(drafts.companyId, companyId)).limit(1);
    await db
      .update(drafts)
      .set({
        channels: {
          email: { subject: "Hello", body: "Email body" },
          linkedinNote: "A note",
          linkedinFollowup: "",
        },
        model: "sonnet",
        via: "mcp-token",
      })
      .where(eq(drafts.id, draft?.id as string));
    const lines = (await sheetRows("Drafts")).filter((r) => r.draft_id === draft?.id);
    expect(lines.map((r) => r.channel)).toEqual(["email", "linkedin_note"]);
    expect(lines[0]).toMatchObject({
      subject: "Hello",
      body: "Email body",
      model: "sonnet",
      saved_via: "mcp-token",
    });
    expect(lines[1]?.subject).toBeNull();
    expect(lines[1]?.body).toBe("A note");
  });

  test("hidden contacts and removed URLs are left out", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    const [visible, hidden] = await db
      .select()
      .from(contacts)
      .where(eq(contacts.companyId, companyId));
    await db
      .update(contacts)
      .set({
        urls: [
          {
            url: "https://x.com/kept",
            verified: false,
            sources: [{ source: "user", seenAt: NOW.toISOString() }],
          },
          {
            url: "https://x.com/gone",
            verified: false,
            sources: [{ source: "user", seenAt: NOW.toISOString() }],
            removedAt: NOW.toISOString(),
          },
        ],
      })
      .where(eq(contacts.id, visible?.id as string));
    await db
      .update(contacts)
      .set({
        urls: [
          {
            url: "https://x.com/hiddenone",
            verified: false,
            sources: [{ source: "user", seenAt: NOW.toISOString() }],
          },
        ],
      })
      .where(eq(contacts.id, hidden?.id as string));
    await hideContact(db, hidden?.id as string, { userId: setup.user.id, via: "web" }, NOW);

    for (const name of ["Contacts", "Contact URL sources"]) {
      const rows = await sheetRows(name);
      expect(rows.some((r) => r.contact_id === hidden?.id)).toBe(false);
      expect(rows.some((r) => String(r.url ?? "").includes("gone"))).toBe(false);
    }
    expect((await sheetRows("Contacts")).some((r) => r.url === "https://x.com/kept")).toBe(true);
  });

  test("a draft body past the cell limit is cut with the marker", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    const [draft] = await db.select().from(drafts).where(eq(drafts.companyId, companyId)).limit(1);
    await db
      .update(drafts)
      .set({
        channels: {
          email: { subject: "Long", body: "x".repeat(40_000) },
          linkedinNote: "",
          linkedinFollowup: "",
        },
      })
      .where(eq(drafts.id, draft?.id as string));
    const rows = (await sheetRows("Drafts")).filter((r) => r.draft_id === draft?.id);
    expect(rows).toHaveLength(1);
    expect(String(rows[0]?.body).endsWith(TRUNCATED)).toBe(true);
    expect(String(rows[0]?.body).length).toBeLessThanOrEqual(32_767);
  });

  test("notes list every entry with its files by name", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    const user = { id: setup.user.id, name: setup.user.name };
    const first = await createEntry(
      db,
      null,
      companyId,
      user,
      { text: "Met Bernard.\u0001", attachmentIds: [] },
      new Date("2026-12-03T09:00:00.000Z"),
    );
    await createEntry(
      db,
      null,
      companyId,
      user,
      { text: "Second note", attachmentIds: [] },
      new Date("2026-12-03T09:30:00.000Z"),
    );
    const fileId = crypto.randomUUID();
    await db.insert(attachments).values({
      id: fileId,
      companyId,
      entryId: first.id,
      uploadedBy: setup.user.id,
      objectKey: `k/${fileId}`,
      filename: "pitch.pdf",
      contentType: "application/pdf",
      sizeBytes: 1234,
      createdAt: new Date("2026-12-03T09:01:00.000Z"),
    });
    const notes = await sheetRows("Notes");
    expect(notes).toHaveLength(2);
    expect(notes.find((r) => r.note_id === first.id)).toMatchObject({
      text: "Met Bernard.",
      author: setup.user.name,
    });
    const files = await sheetRows("Attachments");
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      note_id: first.id,
      file_name: "pitch.pdf",
      content_type: "application/pdf",
      size_bytes: 1234,
    });
    expect(JSON.stringify([notes, files])).not.toContain("@");
  });
});
