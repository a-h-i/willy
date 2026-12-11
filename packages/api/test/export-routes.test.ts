import { beforeEach, describe, expect, test } from "bun:test";
import { ContactRoleSchema, type LeadCardPage } from "@willy/shared";
import { eq } from "drizzle-orm";
import { hideContact } from "../src/contacts/save";
import type { Db } from "../src/db/client";
import {
  attachments,
  companySightings,
  contacts,
  drafts,
  leadEntries,
  leads,
  services,
  sessions,
  userTokens,
} from "../src/db/schema";
import { createEntry } from "../src/entries/write";
import { captureLogs, TEST_USER, testApp } from "./helpers";
import { seedPipeline } from "./insights-fixtures";
import { seedOrdinaryLead } from "./mcp-helpers";
import { readWorkbook } from "./xlsx-read";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** The plan's column tables, every sheet after About in workbook order. */
const LEAD = ["lead_id", "lead_name"];
const HEADERS: Record<string, string[]> = {
  About: ["section", "sheet", "name", "value"],
  Offer: ["service_slug", "service_name", "state", "pitch", "price_notes", "priority_weight"],
  "Offer terms": ["service_slug", "term", "text"],
  Leads: [
    ...LEAD,
    "domain",
    "status",
    "ready_since",
    "last_activity_at",
    "first_found_by",
    "other_found_by",
    "probably_cold",
    "prospect",
    "best_score",
    "services",
    "lead_link",
  ],
  Pitched: [...LEAD, "service_name"],
  "Found by": [...LEAD, "pipeline", "source_url", "first_seen_at"],
  Contacts: [
    ...LEAD,
    "contact_id",
    "contact_name",
    "title",
    "role_kinds",
    "email",
    "known_personally",
    "url",
    "url_kind",
    "url_verified",
  ],
  "Contact URL sources": [...LEAD, "contact_id", "url", "source", "label", "seen_at"],
  Drafts: [
    ...LEAD,
    "draft_id",
    "service_slug",
    "role_kind",
    "addressee_id",
    "addressee_name",
    "state",
    "channel",
    "subject",
    "body",
    "model",
    "saved_at",
    "saved_by",
    "saved_via",
  ],
  "Draft outdated reasons": [...LEAD, "draft_id", "reason"],
  Notes: [...LEAD, "note_id", "author", "written_at", "text"],
  Attachments: [...LEAD, "note_id", "file_name", "content_type", "size_bytes", "attached_at"],
};

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
let logs: ReturnType<typeof captureLogs>;

beforeEach(async () => {
  logs = captureLogs("debug");
  setup = await testApp({ logger: logs.logger });
  db = setup.db;
});

type Request = (typeof setup)["app"]["request"];
type Workbook = Map<string, string[][]>;

async function exportOf(query = "", request: Request = setup.app.request) {
  const res = await request(`/leads/ready/export${query}`);
  expect(res.status).toBe(200);
  return { res, book: readWorkbook(new Uint8Array(await res.arrayBuffer())) };
}

/** A sheet's data rows as objects keyed by header. */
function rowsOf(book: Workbook, name: string): Record<string, string>[] {
  const [header = [], ...rows] = book.get(name) ?? [];
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

const about = (book: Workbook) => rowsOf(book, "About");
const meta = (book: Workbook, name: string) =>
  about(book)
    .filter((r) => r.section === "meta" && r.name === name)
    .map((r) => r.value);

describe("GET /leads/ready/export", () => {
  test("the workbook holds the board's Ready leads under the same filters", async () => {
    const first = await seedPipeline(db, "First finder");
    const second = await seedPipeline(db, "Second finder");
    const one = await seedOrdinaryLead(db);
    const two = await seedOrdinaryLead(db);
    const three = await seedOrdinaryLead(db);
    const four = await seedOrdinaryLead(db);
    const contacted = await seedOrdinaryLead(db);
    await db
      .update(leads)
      .set({ status: "contacted" })
      .where(eq(leads.companyId, contacted.companyId));
    for (const [lead, pipelineId] of [
      [one, first],
      [two, first],
      [three, second],
      [four, second],
      [contacted, second],
    ] as const) {
      await db.insert(companySightings).values({
        companyId: lead.companyId,
        pipelineId,
        sourceUrl: `https://${lead.domain}/`,
        firstSeenAt: new Date("2026-11-01T00:00:00.000Z"),
      });
    }
    const query = `?q=${encodeURIComponent(three.domain)}&foundBy=${second}`;
    const { res, book } = await exportOf(query);

    expect(res.headers.get("content-type")).toBe(XLSX);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const asOf = res.headers.get("x-willy-as-of") as string;
    expect(asOf).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const name = `willy-ready-leads-${asOf.replace(/[:.]/g, "")}.xlsx`;
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="${name}"; filename*=UTF-8''${name}`,
    );
    const board = (await (await setup.app.request(`/leads/ready${query}`)).json()) as LeadCardPage;
    const exported = rowsOf(book, "Leads").map((r) => r.lead_id);
    expect(exported).toEqual([three.companyId]);
    expect(exported).toEqual(board.items.map((c) => c.companyId));
    expect(rowsOf(book, "Found by").map((r) => [r.lead_id, r.pipeline, r.source_url])).toEqual([
      [three.companyId, "Second finder", `https://${three.domain}/`],
    ]);
    expect(meta(book, "format_version")).toEqual(["4"]);
    expect(meta(book, "filter_cutoff")).toEqual(["50"]);
    expect(meta(book, "exported_at")).toEqual([asOf]);
    expect(meta(book, "lead_count")).toEqual([String(exported.length)]);
    expect(meta(book, "filter_search")).toEqual([three.domain]);
    expect(meta(book, "filter_found_by")).toEqual([second]);
  });

  test("About names every sheet and column", async () => {
    await seedOrdinaryLead(db);
    const { book } = await exportOf();

    const guide = about(book).filter((r) => r.section !== "meta");
    const expected = [...book.entries()]
      .filter(([name]) => name !== "About")
      .flatMap(([name, rows]) => [
        { section: "sheet", sheet: name, name: "" },
        ...(rows[0] ?? []).map((column) => ({ section: "column", sheet: name, name: column })),
      ]);
    expect(guide.map(({ section, sheet, name }) => ({ section, sheet, name }))).toEqual(expected);
    for (const row of guide) expect(row.value).not.toBe("");
    for (const row of guide.filter((r) => r.section === "sheet"))
      expect(row.value).toEndWith(" An empty sheet means none known.");
  });

  test("no cell holds JSON or a list", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    await db
      .update(contacts)
      .set({ roleKinds: ["founder", "technical"] })
      .where(eq(contacts.companyId, companyId));
    const { book } = await exportOf();

    expect(Object.fromEntries([...book].map(([name, rows]) => [name, rows[0]]))).toEqual(HEADERS);
    const roles = new Set<string>(ContactRoleSchema.options);
    for (const [_name, [header = [], ...rows]] of book) {
      for (const row of rows) {
        for (const [i, cell] of row.entries()) {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(cell);
          } catch {}
          expect(typeof parsed === "object" && parsed !== null).toBe(false);
          expect(cell).not.toMatch(/\[[^\]]*,[^\]]*\]/);
          expect(cell).not.toMatch(/ · .* · /);
          if (header[i] === "role_kinds" && cell !== "")
            for (const role of cell.split(", ")) expect(roles.has(role)).toBe(true);
        }
      }
    }
    expect(rowsOf(book, "Contacts").some((r) => r.role_kinds === "founder, technical")).toBe(true);
  });

  test("the export leaks no account data", async () => {
    await seedOrdinaryLead(db);
    expect((await setup.anon.request("/leads/ready/export")).status).toBe(401);
    const created = await setup.app.request("/account/mcp-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Claude Code" }),
    });
    expect(created.status).toBe(201);
    const { token } = (await created.json()) as { token: string };
    const happy = await setup.signIn("Happy Loman", "happy@loman.example");

    const { book } = await exportOf("", happy.request);

    expect(meta(book, "exported_by")).toEqual(["Happy Loman"]);
    const hashes = [
      ...(await db.select({ h: sessions.tokenHash }).from(sessions)),
      ...(await db.select({ h: userTokens.tokenHash }).from(userTokens)),
    ].map((r) => r.h);
    const secrets = [
      TEST_USER.email,
      "happy@loman.example",
      "linda-loman-test-session-token",
      token,
      ...hashes,
    ];
    for (const rows of book.values())
      for (const row of rows)
        for (const cell of row) for (const secret of secrets) expect(cell).not.toContain(secret);
  });

  test("a control character in a note and a contact name still gives a valid workbook", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    await db.insert(leadEntries).values({
      companyId,
      userId: setup.user.id,
      text: "Met\u0001 Bernard\u000B today.",
      createdAt: new Date(0),
    });
    const [contact] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(eq(contacts.companyId, companyId))
      .limit(1);
    await db
      .update(contacts)
      .set({ name: "Char\u0001ley\u000B Weaver" })
      .where(eq(contacts.id, contact?.id as string));

    const { book } = await exportOf();

    expect(rowsOf(book, "Notes").map((r) => r.text)).toEqual(["Met Bernard today."]);
    const names = rowsOf(book, "Contacts")
      .filter((r) => r.contact_id === contact?.id)
      .map((r) => r.contact_name);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toBe("Charley Weaver");
  });

  test("every key in a child sheet joins to its parent sheet", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    const note = await createEntry(
      db,
      null,
      companyId,
      { id: setup.user.id, name: setup.user.name },
      { text: "Met Bernard.", attachmentIds: [] },
      new Date(),
    );
    const fileId = crypto.randomUUID();
    await db.insert(attachments).values({
      id: fileId,
      companyId,
      entryId: note.id,
      uploadedBy: setup.user.id,
      objectKey: `k/${fileId}`,
      filename: "pitch.pdf",
      contentType: "application/pdf",
      sizeBytes: 1234,
      createdAt: new Date(),
    });
    const [drafted] = await db
      .select({ id: drafts.id, contactId: drafts.contactId })
      .from(drafts)
      .where(eq(drafts.companyId, companyId))
      .limit(1);
    const hidden = drafted?.contactId as string;
    const [visible] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(eq(contacts.companyId, companyId))
      .orderBy(contacts.name)
      .limit(2)
      .then((rows) => rows.filter((r) => r.id !== hidden));
    await db
      .update(contacts)
      .set({
        urls: [
          {
            url: "https://x.com/bernard",
            verified: false,
            sources: [{ source: "user", seenAt: new Date().toISOString() }],
          },
        ],
      })
      .where(eq(contacts.id, visible?.id as string));
    await hideContact(db, hidden, { userId: setup.user.id, via: "web" }, new Date());
    await db
      .update(services)
      .set({ targetSignals: ["Runs Kubernetes"] })
      .where(eq(services.slug, "ord-1"));
    const { book } = await exportOf();

    const values = (sheet: string, column: string) =>
      rowsOf(book, sheet)
        .map((r) => r[column] ?? "")
        .filter((v) => v !== "");
    const joins = (child: string, column: string, parent: string, key = column) => {
      const keys = new Set(values(parent, key));
      const children = values(child, column);
      expect({ child, column, rows: children.length > 0 }).toEqual({ child, column, rows: true });
      for (const value of children)
        expect({ child, column, value, found: keys.has(value) }).toEqual({
          child,
          column,
          value,
          found: true,
        });
    };
    const nameOf = new Map(rowsOf(book, "Leads").map((r) => [r.lead_id, r.lead_name]));
    for (const [name, [header = []]] of book) {
      if (!header.includes("lead_id")) continue;
      for (const row of rowsOf(book, name))
        expect({ name, lead_name: nameOf.get(row.lead_id ?? "") }).toEqual({
          name,
          lead_name: row.lead_name,
        });
    }
    joins("Contact URL sources", "contact_id", "Contacts");
    joins("Drafts", "addressee_id", "Contacts", "contact_id");
    joins("Attachments", "note_id", "Notes");
    for (const child of ["Offer terms", "Drafts"]) joins(child, "service_slug", "Offer");
    joins("Draft outdated reasons", "draft_id", "Drafts");

    const hiddenDrafts = rowsOf(book, "Drafts").filter((r) => r.draft_id === drafted?.id);
    expect(hiddenDrafts.length).toBeGreaterThan(0);
    for (const row of hiddenDrafts)
      expect([row.addressee_id, row.addressee_name]).toEqual(["", ""]);
    expect(
      rowsOf(book, "Draft outdated reasons")
        .filter((r) => r.draft_id === drafted?.id)
        .map((r) => r.reason),
    ).toContain("contact_hidden");
    for (const rows of book.values())
      for (const row of rows) for (const cell of row) expect(cell).not.toBe(hidden);
  });

  test("the file name is readable by a cross-origin request", async () => {
    const origin = "http://127.0.0.1:5173";
    const { app } = await testApp({ webOrigin: origin });
    const res = await app.request("/leads/ready/export", { headers: { origin } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-expose-headers")).toContain("Content-Disposition");
  });

  test("a bad filter is refused", async () => {
    const ids = Array.from({ length: 51 }, () => crypto.randomUUID()).join(",");
    const res = await setup.app.request(`/leads/ready/export?foundBy=${ids}`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
  });

  test("an empty board exports an About sheet and empty sheets", async () => {
    const { book } = await exportOf();

    expect(meta(book, "lead_count")).toEqual(["0"]);
    for (const [name, rows] of book) {
      if (name === "About" || name === "Offer" || name === "Offer terms") continue;
      expect(rows).toHaveLength(1);
    }
  });

  test("the log line carries ids only", async () => {
    const lead = await seedOrdinaryLead(db);
    await exportOf();

    const lines = logs.records().filter((r) => r.msg === "ready leads exported");
    expect(lines).toHaveLength(1);
    const line = lines[0] as Record<string, unknown>;
    expect(line.userId).toBe(setup.user.id);
    expect(line.leads).toBe(1);
    expect(typeof line.ms).toBe("number");
    const text = JSON.stringify(line);
    for (const word of [`Co ${lead.domain}`, lead.domain, TEST_USER.email, TEST_USER.name])
      expect(text).not.toContain(word);
  });
});
