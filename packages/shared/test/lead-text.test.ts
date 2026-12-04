import { expect, test } from "bun:test";
import { fitVerdict, ruleMissText } from "../src/lead-text";

test("a rule miss reads as the Lead page shows it", () => {
  expect(
    ruleMissText({
      points: 10,
      disqualify: false,
      reason: { kind: "short", needed: 3, found: 1, signals: [] },
    }),
  ).toBe("no match · 0 of 10 points · found 1 of 3");
  expect(
    ruleMissText({ points: null, disqualify: true, reason: { kind: "fact", known: false } }),
  ).toBe("fact unknown · not triggered · disqualifies");
});

test("a missed rank rule says its factor did not apply", () => {
  expect(
    ruleMissText({ points: null, disqualify: false, rank: 0.8, reason: { kind: "none" } }),
  ).toBe("no match · rank ×0.8 not applied");
});

test("a fit verdict reads as the fit card shows it", () => {
  expect(fitVerdict({ disqualifiers: [], adjustedScore: 72 }, true, true, 50)).toBe(
    "ready · cutoff 50",
  );
  expect(fitVerdict({ disqualifiers: [], adjustedScore: 40 }, true, true, 50)).toBe(
    "below cutoff 50",
  );
  expect(fitVerdict({ disqualifiers: [], adjustedScore: 72 }, false, true, 50)).toBe(
    "rules no longer pass",
  );
});

test("an unresearched miss reads not researched yet, even on a disqualifier", () => {
  const reason = { kind: "unresearched" } as const;
  expect(ruleMissText({ points: 10, disqualify: false, reason })).toBe("not researched yet");
  expect(ruleMissText({ points: null, disqualify: true, reason })).toBe("not researched yet");
});
