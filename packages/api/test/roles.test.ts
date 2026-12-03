import { describe, expect, test } from "bun:test";
import type { LeaderRole } from "@willy/shared";
import { roleOf } from "../src/flows/roles";

const leaders: { name: string; role: LeaderRole }[] = [
  { name: "Willy Loman", role: "founder" },
  { name: "Biff  Loman", role: "ceo" },
  { name: "Bernard", role: "cto" },
  { name: "Howard Wagner", role: "other" },
];

describe("roleOf", () => {
  test("a leader whose name matches the author gives that role, case and whitespace folded", () => {
    expect(roleOf("  willy\tLOMAN ", leaders, false)).toBe("founder");
    expect(roleOf("Biff Loman", leaders, true)).toBe("ceo");
    expect(roleOf("bernard", leaders, false)).toBe("cto");
  });

  test("a leader without a named role is team", () => {
    expect(roleOf("Howard Wagner", leaders, true)).toBe("team");
  });

  test("no author on a company feed is company", () => {
    expect(roleOf(undefined, leaders, true)).toBe("company");
    expect(roleOf("  ", leaders, true)).toBe("company");
  });

  test("anything else is unknown", () => {
    expect(roleOf(undefined, leaders, false)).toBe("unknown");
    expect(roleOf("Charley", leaders, true)).toBe("unknown");
    expect(roleOf("Willy", leaders, true)).toBe("unknown");
  });
});
