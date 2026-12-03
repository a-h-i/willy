import { expect, test } from "bun:test";
import { aboutSheet } from "../src/export/about";
import { readExport } from "../src/export/read";
import { leadSheets } from "../src/export/sheets-lead";
import { rankingSheets } from "../src/export/sheets-ranking";
import { writeWorkbook } from "../src/export/workbook";
import { seedExportVolume } from "./export-volume";
import { testApp } from "./helpers";

const LEADS = 5_000;
/** Three quarters of the server's 60 s idle timeout. */
const BUILD_BUDGET_MS = 45_000;

test.skipIf(!process.env.WILLY_VOLUME_TEST)(
  "a 5 000-lead workbook is built within the idle-timeout budget (leads shaped like seedOrdinaryLead)",
  async () => {
    const { db } = await testApp();
    await seedExportVolume(db, LEADS);

    const started = performance.now();
    const snapshot = await readExport(db, {});
    const sheets = [...rankingSheets(snapshot, "https://willy.test"), ...leadSheets(snapshot)];
    const buffer = await writeWorkbook([
      aboutSheet(snapshot, { name: "Linda" }, sheets),
      ...sheets,
    ]);
    const ms = Math.round(performance.now() - started);
    console.log(`export build of ${snapshot.leads.length} leads: ${ms} ms, ${buffer.length} bytes`);

    expect(snapshot.leads).toHaveLength(LEADS);
    const signalRows = sheets.find((s) => s.name === "Signals")?.rows.length ?? 0;
    expect(signalRows).toBeGreaterThanOrEqual(200_000);
    const first = snapshot.leads[0];
    expect(first?.detail.fits).toHaveLength(3);
    expect(first?.contacts.contacts).toHaveLength(4);
    expect(first?.slots.suggested.filter((s) => s.current)).toHaveLength(6);
    expect(first?.entries).toHaveLength(2);
    expect(first?.detail.industries).toHaveLength(1);
    expect(ms).toBeLessThan(BUILD_BUDGET_MS);
  },
  300_000,
);
