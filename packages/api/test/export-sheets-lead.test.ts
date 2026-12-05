import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactUrl, Signal } from "@willy/shared";
import { eq } from "drizzle-orm";
import { hideContact } from "../src/contacts/save";
import type { Db } from "../src/db/client";
import { attachments, contacts, drafts, leads, signalFlags } from "../src/db/schema";
import { createEntry } from "../src/entries/write";
import { readExport } from "../src/export/read";
import { leadSheets } from "../src/export/sheets-lead";
import { TRUNCATED } from "../src/export/workbook";
import { setFlag } from "../src/leads/actions";
import { testApp } from "./helpers";
import { type SeedSignal, seedOrdinaryLead, seedSignals } from "./mcp-helpers";

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
const NOW = new Date("2026-12-03T10:00:00.000Z");

beforeEach(async () => {
  setup = await testApp({ now: () => NOW });
  db = setup.db;
});

type Row = Record<string, string | number | boolean | null>;

async function sheetRows(name: string): Promise<Row[]> {
  const sheets = leadSheets(await readExport(db, {}));
  const sheet = sheets.find((s) => s.name === name);
  if (!sheet) throw new Error(`no sheet ${name}`);
  return sheet.rows.map((row) =>
    Object.fromEntries(sheet.columns.map((c, i) => [c.name, row[i] ?? null])),
  );
}

const sig = (step: SeedSignal["step"], signal: SeedSignal["signal"]): SeedSignal => ({
  step,
  signal,
});

describe("leadSheets", () => {
  test("every sheet starts with the lead columns, in order", async () => {
    await seedOrdinaryLead(db);
    const sheets = leadSheets(await readExport(db, {}));
    expect(sheets.map((s) => s.name)).toEqual([
      "Facts",
      "Fact sources",
      "Signals",
      "Signal fields",
      "Contacts",
      "Contact URL sources",
      "Proposed addressees",
      "Drafts",
      "Draft outdated reasons",
      "Notes",
      "Attachments",
    ]);
    for (const s of sheets)
      expect(s.columns.slice(0, 2).map((c) => c.name)).toEqual(["lead_id", "lead_name"]);
  });

  test("list-valued signals become one row per item", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    await seedSignals(db, companyId, [
      sig("jobs", {
        type: "job_post",
        url: "https://jobs.example/1",
        value: { board: "lever", title: "SRE", location: "Berlin", keywords: ["k8s", "terraform"] },
      }),
      sig("github", {
        type: "github_org",
        url: "https://github.com/acme",
        value: { login: "acme", publicRepos: 12, languages: ["Go", "Rust"] },
      }),
      sig("tenders", {
        type: "tender",
        url: "https://ted.example/1",
        value: {
          source: "ted",
          noticeId: "n1",
          role: "buyer",
          title: "Cloud migration",
          buyer: "City",
          valueAmount: 120000,
          currency: "EUR",
          deadline: "2027-01-15T00:00:00.000Z",
          cpv: ["72000000"],
          matchedBy: "code",
          noticeType: "tender",
        } as Signal["value"],
      }),
    ]);
    const signals = await sheetRows("Signals");
    const job = signals.find((r) => r.type === "job_post");
    expect(job?.value).toBe("SRE — Berlin");
    expect(String(job?.value)).not.toContain("k8s");
    const github = signals.find((r) => r.type === "github_org");
    expect(github?.value).toBe("acme: 12 repos");
    const tender = signals.find((r) => r.type === "tender");
    expect(tender).toMatchObject({
      value: "Cloud migration",
      amount: 120000,
      currency: "EUR",
      deadline: "2027-01-15T00:00:00.000Z",
    });
    expect(signals.find((r) => r.type === "tech")?.amount).toBeNull();

    const fields = await sheetRows("Signal fields");
    const of = (type: string, field: string) =>
      fields.filter((r) => r.type === type && r.field === field).map((r) => [r.item_no, r.value]);
    expect(of("job_post", "keywords")).toEqual([
      [1, "k8s"],
      [2, "terraform"],
    ]);
    expect(of("github_org", "languages")).toEqual([
      [1, "Go"],
      [2, "Rust"],
    ]);
    expect(of("github_org", "publicRepos")).toEqual([[null, 12]]);
    expect(of("tender", "valueAmount")).toEqual([[null, 120000]]);
    expect(of("tender", "cpv")).toEqual([[1, "72000000"]]);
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

    for (const name of ["Contacts", "Contact URL sources", "Proposed addressees"]) {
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

  test("signals carry their flag, citation and evidence", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    await setFlag(db, companyId, "tech:tech 3", true, NOW);
    await db
      .update(leads)
      .set({ status: "ready", score: 70 })
      .where(eq(leads.companyId, companyId));
    const rows = await sheetRows("Signals");
    expect(rows.filter((r) => r.flagged === true).map((r) => r.signal_key)).toEqual([
      "tech:tech 3",
    ]);
    expect(rows.find((r) => r.signal_key === "tech:tech 3")?.evidence).toBe(
      "tech 3 seen in a script tag",
    );
    expect(rows.find((r) => r.signal_key === "tech:tech 20")?.cited).toBe(true);
    expect(rows.find((r) => r.signal_key === "tech:tech 4")?.cited).toBe(false);
    expect(String(rows.find((r) => r.type === "post")?.evidence)).toContain("Post");
  });

  test("facts show the Lead page value with its provider and sources", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    await seedSignals(db, companyId, [
      sig("facts", {
        type: "team_size",
        url: "https://site.example/team",
        value: { count: 40, provider: "site", sources: ["https://new.example/"] },
      }),
      sig("facts", {
        type: "team_size",
        url: "https://wikidata.example/q1",
        value: {
          count: 80,
          provider: "wikidata",
          sources: ["https://src.example/a", "https://src.example/b"],
        },
      }),
    ]);
    const page = (await (await setup.app.request(`/leads/${companyId}`)).json()) as {
      facts: { teamSize?: number };
    };
    expect(page.facts.teamSize).toBe(80);
    const facts = (await sheetRows("Facts")).filter((r) => r.fact === "team_size");
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      value: "80 people",
      provider: "Wikidata",
      label: "Size",
    });
    const sources = (await sheetRows("Fact sources")).filter((r) => r.fact === "team_size");
    expect(sources.map((r) => r.url)).toEqual(["https://src.example/a", "https://src.example/b"]);
  });

  test("facts read by the Facts model name it as their provider", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    const sources = ["https://src.example/a"];
    await seedSignals(db, companyId, [
      sig("facts", {
        type: "team_size",
        url: "https://src.example/a",
        value: { count: 40, provider: "search-local", sources },
      }),
      sig("facts", {
        type: "headquarters",
        url: "https://src.example/a",
        value: { country: "PT", provider: "search-remote", sources },
      }),
      sig("facts", {
        type: "founded",
        url: "https://src.example/a",
        value: { year: 1950, provider: "pages", sources },
      }),
    ]);
    const providers = Object.fromEntries(
      (await sheetRows("Facts")).map((r) => [r.fact, r.provider]),
    );
    expect(providers).toMatchObject({
      team_size: "Web search + Facts model",
      headquarters: "Web search + Facts model",
      founded: "Company pages + Facts model",
    });
  });

  test("a flagged largest team size is dropped, as on the Lead page", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    await seedSignals(db, companyId, [
      sig("facts", {
        type: "team_size",
        url: "https://a.example/",
        value: { count: 500, provider: "site", sources: ["https://a.example/"] },
      }),
      sig("facts", {
        type: "team_size",
        url: "https://b.example/",
        value: { count: 60, provider: "wikidata", sources: ["https://b.example/"] },
      }),
    ]);
    await db.insert(signalFlags).values({
      companyId,
      signalKey: "team_size:500",
      signalType: "team_size",
      createdAt: NOW,
    });
    const page = (await (await setup.app.request(`/leads/${companyId}`)).json()) as {
      facts: { teamSize?: number };
    };
    expect(page.facts.teamSize).toBe(60);
    const row = (await sheetRows("Facts")).find((r) => r.fact === "team_size");
    expect(row).toMatchObject({
      value: "60 people",
      provider: "Wikidata",
      signal_key: "team_size:60",
    });
  });

  test("a flagged leader is left out of Facts and Fact sources, as other flagged facts are", async () => {
    const { companyId } = await seedOrdinaryLead(db);
    const leader = (name: string, url: string): SeedSignal =>
      sig("facts", {
        type: "leader",
        url,
        value: { name, role: "ceo", provider: "site", sources: [url] },
      });
    await seedSignals(db, companyId, [
      leader("Willy Loman", "https://a.example/team"),
      leader("Ben Loman", "https://b.example/team"),
    ]);
    await setFlag(db, companyId, "leader:ben loman", true, NOW);
    await db
      .update(leads)
      .set({ status: "ready", score: 70 })
      .where(eq(leads.companyId, companyId));

    const facts = (await sheetRows("Facts")).filter((r) => r.fact === "leader");
    expect(facts.map((r) => r.signal_key)).toEqual(["leader:willy loman"]);
    const sources = (await sheetRows("Fact sources")).filter((r) => r.fact === "leader");
    expect(sources.map((r) => r.url)).toEqual(["https://a.example/team"]);
    const signals = (await sheetRows("Signals")).filter((r) => r.type === "leader");
    expect(signals.find((r) => r.signal_key === "leader:ben loman")?.flagged).toBe(true);
  });
});
