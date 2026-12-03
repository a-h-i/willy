import { describe, expect, test } from "bun:test";
import {
  CELL_MAX,
  type Cell,
  ROW_MAX,
  type Sheet,
  SheetTooLongError,
  TRUNCATED,
  writeWorkbook,
} from "../src/export/workbook";
import { readWorkbook } from "./xlsx-read";

function sheet(name: string, rows: Cell[][], columns = ["a", "b", "c", "d"]): Sheet {
  return {
    name,
    about: `${name} sheet`,
    columns: columns.map((c) => ({ name: c, meaning: c, width: 12 })),
    rows,
  };
}

async function roundTrip(sheets: Sheet[]) {
  return readWorkbook(await writeWorkbook(sheets));
}

describe("writeWorkbook", () => {
  test("sheets round-trip in order with their headers and cells", async () => {
    const read = await roundTrip([
      sheet("First", [
        ["text", 72.5, true, null],
        ["<&>\"' \u{1F600}", null, "after", false],
      ]),
      sheet("Second", [["x", "y", "z", "w"]]),
    ]);
    expect([...read.keys()]).toEqual(["First", "Second"]);
    expect(read.get("First")).toEqual([
      ["a", "b", "c", "d"],
      ["text", "72.5", "true", ""],
      ["<&>\"' \u{1F600}", "", "after", "false"],
    ]);
    expect(read.get("Second")).toEqual([
      ["a", "b", "c", "d"],
      ["x", "y", "z", "w"],
    ]);
  });

  test("characters XML forbids are removed", async () => {
    const read = await roundTrip([
      sheet("S", [["a\u0001b\uD800c\u000Bd", "\u{1F600}", "\t\n", "\uDC00￾￿x"]]),
    ]);
    expect(read.get("S")?.[1]).toEqual(["abcd", "\u{1F600}", "\t\n", "x"]);
  });

  test("text past the cell limit is cut with the marker", async () => {
    const long = "x".repeat(70_000);
    const exact = "y".repeat(CELL_MAX);
    const split = `${"z".repeat(CELL_MAX - TRUNCATED.length - 1)}\u{1F600}${"z".repeat(100)}`;
    const read = await roundTrip([sheet("S", [[long, exact, split, "ok"]])]);
    const [cut, same, moved] = (read.get("S") as string[][])[1] as string[];
    expect(cut?.length).toBeLessThanOrEqual(CELL_MAX);
    expect(cut?.length).toBeGreaterThanOrEqual(CELL_MAX - 1);
    expect(cut?.endsWith(TRUNCATED)).toBe(true);
    expect(same).toBe(exact);
    expect(moved?.endsWith(TRUNCATED)).toBe(true);
    expect(moved?.length).toBeLessThanOrEqual(CELL_MAX);
    expect(moved).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });

  test("a sheet past the row limit is refused", async () => {
    const row: Cell[] = ["a", "b", "c", "d"];
    const rows = Array.from({ length: ROW_MAX }, () => row);
    const error = await writeWorkbook([sheet("Big", rows)]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SheetTooLongError);
    expect((error as SheetTooLongError).sheet).toBe("Big");
  });

  test("a sheet name over 31 characters is refused", async () => {
    await expect(writeWorkbook([sheet("n".repeat(32), [])])).rejects.toThrow();
  });

  test("a row whose length differs from its columns is refused", async () => {
    await expect(writeWorkbook([sheet("S", [["only one"]])])).rejects.toThrow();
  });
});
