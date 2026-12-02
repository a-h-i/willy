import { beforeEach, describe, expect, test } from "bun:test";
import { isNewSince, readLookedAt, writeLookedAt } from "../src/leads/looked-at";

describe("looked-at", () => {
  beforeEach(() => localStorage.clear());

  test("isNewSince is false without a stored time", () => {
    expect(isNewSince("2026-11-20T10:00:00.000Z", null)).toBe(false);
  });

  test("isNewSince is true only for a change after the stored time", () => {
    const since = "2026-11-20T10:00:00.000Z";
    expect(isNewSince("2026-11-20T10:00:01.000Z", since)).toBe(true);
    expect(isNewSince("2026-11-20T10:00:00.000Z", since)).toBe(false);
    expect(isNewSince("2026-11-19T10:00:00.000Z", since)).toBe(false);
  });

  test("a written time is read back", () => {
    expect(readLookedAt()).toBeNull();
    writeLookedAt("2026-11-20T10:00:00.000Z");
    expect(readLookedAt()).toBe("2026-11-20T10:00:00.000Z");
  });

  test("a stored value that is not a time reads as never stored", () => {
    for (const value of ["not a time", "0000-01-01T00:00:00.000Z"]) {
      localStorage.setItem("willy.leads.lookedAt", value);
      expect(readLookedAt()).toBeNull();
    }
  });

  test("storage errors are swallowed", () => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error("quota");
    };
    try {
      expect(() => writeLookedAt("2026-11-20T10:00:00.000Z")).not.toThrow();
    } finally {
      Storage.prototype.setItem = original;
    }
  });
});
