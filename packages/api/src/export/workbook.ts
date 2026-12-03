import writeExcelFile from "write-excel-file/node";

export type Cell = string | number | boolean | null;

export interface Column {
  name: string;
  meaning: string;
  width: number;
}

export interface Sheet {
  name: string;
  about: string;
  columns: Column[];
  rows: Cell[][];
}

export const CELL_MAX = 32_767;
export const ROW_MAX = 1_048_576;
export const TRUNCATED = "… [truncated]";
const SHEET_NAME_MAX = 31;

const XML_FORBIDDEN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching the control characters is the point
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F]|\uFFFE|\uFFFF|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export class SheetTooLongError extends Error {
  constructor(
    readonly sheet: string,
    readonly rows: number,
  ) {
    super(`sheet ${sheet} needs ${rows} rows, the limit is ${ROW_MAX}`);
  }
}

export function cellText(text: string): string {
  const clean = text.replace(XML_FORBIDDEN, "");
  if (clean.length <= CELL_MAX) return clean;
  let keep = CELL_MAX - TRUNCATED.length;
  const last = clean.charCodeAt(keep - 1);
  if (last >= 0xd800 && last <= 0xdbff) keep -= 1;
  return clean.slice(0, keep) + TRUNCATED;
}

function toCell(cell: Cell): { value: string | number | boolean } | null {
  if (cell === null) return null;
  if (typeof cell !== "string") return { value: cell };
  const text = cellText(cell);
  return text === "" ? null : { value: text };
}

function validate(sheet: Sheet): void {
  if (sheet.name.length > SHEET_NAME_MAX)
    throw new Error(`sheet name ${sheet.name} is over ${SHEET_NAME_MAX} characters`);
  const total = sheet.rows.length + 1;
  if (total > ROW_MAX) throw new SheetTooLongError(sheet.name, total);
  for (const [i, row] of sheet.rows.entries()) {
    if (row.length !== sheet.columns.length) {
      throw new Error(
        `sheet ${sheet.name} row ${i + 1} has ${row.length} cells for ${sheet.columns.length} columns`,
      );
    }
  }
}

export async function writeWorkbook(sheets: Sheet[]): Promise<Buffer> {
  for (const sheet of sheets) validate(sheet);
  const buffer = await writeExcelFile(
    sheets.map((sheet) => ({
      sheet: sheet.name,
      data: [
        sheet.columns.map((c) => ({ value: cellText(c.name), fontWeight: "bold" as const })),
        ...sheet.rows.map((row) => row.map(toCell)),
      ],
      columns: sheet.columns.map((c) => ({ width: c.width })),
      stickyRowsCount: 1,
    })),
  ).toBuffer();
  return Buffer.from(buffer);
}
