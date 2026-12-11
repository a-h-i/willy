import { describe, expect, test } from "bun:test";
import { checkCondition, evaluate } from "@willy/shared/cel";

const context = {
  entity: null,
  view: {},
  results: {},
  trigger: { kind: "click" as const, userId: "u" },
  seenAt: { "research.brief": new Date("2026-11-01T00:00:00.000Z") },
  now: new Date("2026-12-01T00:00:00.000Z"),
};

describe("cel time", () => {
  test("a timestamp is rendered as ISO and a duration as its string", () => {
    expect(evaluate('seenAt["research.brief"]', context)).toBe("2026-11-01T00:00:00.000Z");
    expect(evaluate("now", context)).toBe("2026-12-01T00:00:00.000Z");
    expect(evaluate('now - seenAt["research.brief"]', context)).toBe("2592000s");
    expect(evaluate('seenAt["research.brief"] + duration("48h")', context)).toBe(
      "2026-11-03T00:00:00.000Z",
    );
  });

  test("seenAt and now type-check as timestamps", () => {
    expect(checkCondition('seenAt["research.brief"] < now').ok).toBe(true);
    expect(checkCondition('seenAt["research.brief"] < 3').ok).toBe(false);
  });
});
