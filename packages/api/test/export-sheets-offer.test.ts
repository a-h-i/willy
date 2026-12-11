import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadCard } from "@willy/shared";
import type { Db } from "../src/db/client";
import { companies, leads, services } from "../src/db/schema";
import { readExport } from "../src/export/read";
import { offerSheets } from "../src/export/sheets-offer";
import type { Cell, Sheet } from "../src/export/workbook";
import { ACTIVATED, testApp } from "./helpers";
import { seedOrdinaryLead } from "./mcp-helpers";
import { insertServices, score } from "./readiness-fixtures";

const ORIGIN = "https://willy.test";

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
let appNow = new Date();

beforeEach(async () => {
  setup = await testApp({ now: () => appNow });
  db = setup.db;
});

type Row = Record<string, Cell>;

function rowsOf(sheets: Sheet[], name: string): Row[] {
  const sheet = sheets.find((s) => s.name === name);
  if (!sheet) throw new Error(`no sheet ${name}`);
  return sheet.rows.map(
    (r) => Object.fromEntries(sheet.columns.map((c, i) => [c.name, r[i] ?? null])) as Row,
  );
}

async function build(query = {}) {
  const snapshot = await readExport(db, { cutoff: 50, ...query });
  appNow = new Date(snapshot.asOf);
  return { snapshot, sheets: offerSheets(snapshot, ORIGIN) };
}

describe("offerSheets", () => {
  test("Leads carries the board's leads in its order", async () => {
    for (let i = 0; i < 3; i++) await seedOrdinaryLead(db);
    const { sheets } = await build();

    const board = (await (await setup.app.request("/leads/ready")).json()) as {
      items: LeadCard[];
    };
    const leadRows = rowsOf(sheets, "Leads");
    expect(leadRows.map((r) => r.lead_id)).toEqual(board.items.map((c) => c.companyId));
    for (const [i, card] of board.items.entries()) {
      expect(leadRows[i]).toMatchObject({
        domain: card.domain,
        status: "ready",
        ready_since: card.readyAt,
        lead_link: `${ORIGIN}/leads/${card.companyId}`,
      });
    }
  });

  test("Leads carries the best score and the services at or above the cutoff", async () => {
    await insertServices(db, ["audit", "advice", "extra"]);
    const [companyId] = await db
      .insert(companies)
      .values({ domain: "scored.example", name: "Scored" })
      .returning({ id: companies.id });
    const id = companyId?.id as string;
    await db.insert(leads).values({ companyId: id, status: "new", statusAt: new Date() });
    await db.insert(companies).values({ domain: "plain.example", name: "Plain" });
    await score(db, setup.user.id, id, { audit: 70, advice: 55, extra: 20 }, new Date());
    const { sheets } = await build();

    const scored = rowsOf(sheets, "Leads").find((r) => r.lead_id === id);
    expect(scored).toMatchObject({
      best_score: 70,
      services: "Service audit (70), Service advice (55)",
    });
    const strict = await build({ cutoff: 60 });
    expect(rowsOf(strict.sheets, "Leads").find((r) => r.lead_id === id)).toMatchObject({
      services: "Service audit (70)",
    });
  });

  test("Leads gives ready_since as when the lead became ready, not its last status change", async () => {
    await insertServices(db, ["audit"]);
    const [company] = await db
      .insert(companies)
      .values({ domain: "since.example", name: "Since" })
      .returning({ id: companies.id });
    const id = company?.id as string;
    await db
      .insert(leads)
      .values({ companyId: id, status: "new", statusAt: new Date("2026-01-01T00:00:00Z") });
    const scoredAt = new Date("2026-02-03T04:05:06Z");
    await score(db, setup.user.id, id, { audit: 80 }, scoredAt);
    const { sheets } = await build();

    expect(rowsOf(sheets, "Leads").find((r) => r.lead_id === id)).toMatchObject({
      ready_since: scoredAt.toISOString(),
    });
  });

  test("a person's ready lead with no score has empty best score and services", async () => {
    await seedOrdinaryLead(db);
    const { sheets } = await build();

    expect(rowsOf(sheets, "Leads")[0]).toMatchObject({ best_score: null, services: null });
  });

  test("Offer lists every service once with its state, and Offer terms its terms", async () => {
    await db.insert(services).values([
      {
        slug: "ruled",
        name: "Ruled",
        pitch: "p",
        targetSignals: ["hiring devs", "uses Rails"],
        disqualifiers: ["agency"],
        ...ACTIVATED,
      },
      { slug: "off", name: "Off", pitch: "p", active: false, activatedAt: ACTIVATED.activatedAt },
      { slug: "never", name: "Never", pitch: "p", active: false },
    ]);

    const { sheets } = await build();

    const offer = rowsOf(sheets, "Offer");
    expect(offer.map((r) => [r.service_slug, r.state]).sort()).toEqual([
      ["never", "unactivated"],
      ["off", "deactivated"],
      ["ruled", "active"],
    ]);
    const terms = rowsOf(sheets, "Offer terms").filter((r) => r.service_slug === "ruled");
    expect(terms.map((r) => [r.term, r.text])).toEqual([
      ["target_signal", "hiring devs"],
      ["target_signal", "uses Rails"],
      ["disqualifier", "agency"],
    ]);
  });

  test("the search chooses leads but never narrows Offer", async () => {
    await seedOrdinaryLead(db);
    const { domain } = await seedOrdinaryLead(db);

    const { sheets } = await build({ q: domain });

    expect(rowsOf(sheets, "Leads").map((r) => r.domain)).toEqual([domain]);
    expect(rowsOf(sheets, "Offer")).toHaveLength(5);
  });
});
