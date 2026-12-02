import { describe, expect, test } from "bun:test";
import { etaText } from "../src/system/eta";

describe("etaText", () => {
  test("etaText reads null, 45, 2400 and 4800 seconds", () => {
    expect(etaText(null)).toBe("no estimate yet");
    expect(etaText(45)).toBe("about a minute left");
    expect(etaText(2400)).toBe("about 40 min left");
    expect(etaText(4800)).toBe("about 1 h 20 min left");
  });

  test("a whole hour drops the minutes", () => {
    expect(etaText(3600)).toBe("about 1 h left");
    expect(etaText(7200)).toBe("about 2 h left");
  });

  test("minutes round to five above ten and stay exact below", () => {
    expect(etaText(7 * 60)).toBe("about 7 min left");
    expect(etaText(13 * 60)).toBe("about 15 min left");
  });
});
