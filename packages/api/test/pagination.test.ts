import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { BadCursorError, decodeCursor, encodeCursor, takePage } from "../src/pagination";

const shape = z.tuple([z.iso.datetime(), z.uuid()]);
const key = ["2026-12-01T10:00:00.000Z", "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f"] as const;

describe("cursors", () => {
  test("a cursor round-trips its key", () => {
    expect(decodeCursor("a", encodeCursor("a", key), shape)).toEqual([...key]);
  });

  test("a cursor of another list is rejected", () => {
    expect(() => decodeCursor("b", encodeCursor("a", key), shape)).toThrow(BadCursorError);
  });

  test("garbage, base64 of non-JSON, a wrong-length key and a wrongly typed key are rejected", () => {
    const bad = [
      "%%%",
      Buffer.from("hello").toString("base64url"),
      encodeCursor("a", [key[0]]),
      encodeCursor("a", ["yesterday", "x"]),
    ];
    for (const cursor of bad) {
      expect(() => decodeCursor("a", cursor, shape)).toThrow(BadCursorError);
    }
  });
});

describe("takePage", () => {
  test("returns limit rows and a cursor when one more row exists, and no cursor on the last page", () => {
    const keyOf = (n: number) => [String(n)];
    const full = takePage([1, 2, 3], 2, "n", keyOf);
    expect(full.items).toEqual([1, 2]);
    expect(full.nextCursor).toBe(encodeCursor("n", ["2"]));
    const last = takePage([1, 2], 2, "n", keyOf);
    expect(last.items).toEqual([1, 2]);
    expect(last.nextCursor).toBeNull();
  });
});
