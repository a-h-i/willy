import type { ExportLead, ExportSnapshot } from "./read";
import type { Cell, Column, Sheet } from "./workbook";

export const col = (name: string, meaning: string, width = 20): Column => ({
  name,
  meaning,
  width,
});

const LEAD_COLUMNS: Column[] = [
  col("lead_id", "The lead's id.", 38),
  col("lead_name", "The lead's company name.", 28),
];

/** One sheet whose rows each start with the lead's id and name. */
export function leadSheet(
  s: ExportSnapshot,
  name: string,
  about: string,
  columns: Column[],
  rowsOf: (lead: ExportLead, index: number) => Cell[][],
): Sheet {
  return {
    name,
    about,
    columns: [...LEAD_COLUMNS, ...columns],
    rows: s.leads.flatMap((lead, i) =>
      rowsOf(lead, i).map((row) => [lead.card.companyId, lead.card.name, ...row]),
    ),
  };
}
