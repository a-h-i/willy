import { beforeEach, describe, expect, test } from "bun:test";
import { clearLegacyLookedAt, isNewSince, legacyLookedAt } from "../src/leads/looked-at";

const KEY = "willy.leads.lookedAt";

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

  test("a legacy time is read back and cleared", () => {
    expect(legacyLookedAt()).toBeNull();
    localStorage.setItem(KEY, "2026-11-20T10:00:00.000Z");
    expect(legacyLookedAt()).toBe("2026-11-20T10:00:00.000Z");
    clearLegacyLookedAt();
    expect(legacyLookedAt()).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  test("a stored value that is not a time reads as never stored", () => {
    for (const value of ["not a time", "0000-01-01T00:00:00.000Z"]) {
      localStorage.setItem(KEY, value);
      expect(legacyLookedAt()).toBeNull();
    }
  });

  test("storage errors are swallowed", () => {
    const get = Storage.prototype.getItem;
    const remove = Storage.prototype.removeItem;
    Storage.prototype.getItem = () => {
      throw new Error("denied");
    };
    Storage.prototype.removeItem = () => {
      throw new Error("denied");
    };
    try {
      expect(legacyLookedAt()).toBeNull();
      expect(() => clearLegacyLookedAt()).not.toThrow();
    } finally {
      Storage.prototype.getItem = get;
      Storage.prototype.removeItem = remove;
    }
  });
});
