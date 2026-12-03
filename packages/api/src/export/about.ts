import { buildVersion } from "../config";
import type { ExportSnapshot } from "./read";
import type { Cell, Sheet } from "./workbook";

export const EXPORT_FORMAT_VERSION = 1;

const EMPTY_MEANS = " An empty sheet means none known.";

/** The About sheet: the export's metadata, then a guide to every sheet and column of `sheets`. */
export function aboutSheet(s: ExportSnapshot, by: { name: string }, sheets: Sheet[]): Sheet {
  const meta = (name: string, value: Cell): Cell[] => ["meta", null, name, value];
  const rows: Cell[][] = [
    meta("exported_at", s.asOf),
    meta("exported_by", by.name),
    meta("willy_version", buildVersion()),
    meta("format_version", EXPORT_FORMAT_VERSION),
    meta("filter_search", s.query.q ?? null),
    ...(s.query.services ?? []).map((slug) => meta("filter_service", slug)),
    ...(s.query.sources ?? []).map((id) => meta("filter_source", id)),
    meta("lead_count", s.leads.length),
    meta("ranking_cutoff", s.cutoff),
    ...sheets.flatMap((sheet): Cell[][] => [
      ["sheet", sheet.name, null, sheet.about + EMPTY_MEANS],
      ...sheet.columns.map((c): Cell[] => ["column", sheet.name, c.name, c.meaning]),
    ]),
  ];
  return {
    name: "About",
    about: "The export's metadata, then one row per sheet and per column with its meaning.",
    columns: [
      { name: "section", meaning: "meta, sheet or column", width: 10 },
      { name: "sheet", meaning: "The sheet a guide row describes", width: 22 },
      { name: "name", meaning: "The metadata key or the column name", width: 24 },
      { name: "value", meaning: "The metadata value or the meaning", width: 80 },
    ],
    rows,
  };
}
