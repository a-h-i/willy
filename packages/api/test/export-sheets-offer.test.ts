import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadCard } from "@willy/shared";
import type { Db } from "../src/db/client";
import { services } from "../src/db/schema";
import { readExport } from "../src/export/read";
import { offerSheets } from "../src/export/sheets-offer";
import type { Cell, Sheet } from "../src/export/workbook";
import { ACTIVATED, testApp } from "./helpers";
import { seedOrdinaryLead } from "./mcp-helpers";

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
        ready_since: card.statusAt,
        lead_link: `${ORIGIN}/leads/${card.companyId}`,
      });
    }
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
