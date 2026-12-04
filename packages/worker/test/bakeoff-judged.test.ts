import { describe, expect, test } from "bun:test";
import { compareJudged, type JudgedFit, type JudgeVerdict } from "../src/bakeoff/judged";

const verdict = (c: string, score: number, disqualified = false): JudgeVerdict => ({
  case: c,
  score,
  disqualified,
});
const fit = (c: string, score: number, disqualified = false): JudgedFit => ({
  case: c,
  ok: true,
  score,
  disqualified,
});
const failed = (c: string): JudgedFit => ({ case: c, ok: false, error: "bad json" });

describe("compareJudged", () => {
  test("counts over-scores past 20 points and wrong disqualifications", () => {
    const r = compareJudged(
      [verdict("a", 20), verdict("b", 50)],
      [fit("a", 30), fit("b", 50)],
      [fit("a", 45), fit("b", 50, true)],
    );
    expect(r.baseline.overScored).toBe(0);
    expect(r.researched.overScored).toBe(1);
    expect(r.researched.wrongDisqualified).toBe(1);
    expect(r.passes).toBe(false);
  });

  test("passes when researched fits are no worse on both counts", () => {
    const r = compareJudged(
      [verdict("a", 20), verdict("b", 50)],
      [fit("a", 60), fit("b", 50)],
      [fit("a", 60), fit("b", 55)],
    );
    expect(r.baseline.overScored).toBe(1);
    expect(r.researched.overScored).toBe(1);
    expect(r.passes).toBe(true);
  });

  test("compares only cases both arms fitted and fails on more researched failures", () => {
    const verdicts = [verdict("a", 20), verdict("b", 20), verdict("c", 20)];
    const baseline = [fit("a", 20), fit("b", 80), failed("c")];
    const researched = [fit("a", 20), failed("b"), failed("c")];
    const r = compareJudged(verdicts, baseline, researched);
    expect(r.compared).toBe(1);
    expect(r.baseline.overScored).toBe(0);
    expect(r.baseline.failures).toBe(1);
    expect(r.researched.failures).toBe(2);
    expect(r.passes).toBe(false);
  });

  test("uses effective scores", () => {
    const r = compareJudged([verdict("a", 0, true)], [fit("a", 60, true)], [fit("a", 60, true)]);
    expect(r.researched.overScored).toBe(0);
    expect(r.researched.wrongDisqualified).toBe(0);
    expect(r.researched.meanSignedError).toBe(0);
  });
});
