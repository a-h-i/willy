import { expect, test } from "bun:test";
import { citationLabels } from "../src/citations";

test("labels number citations in order of first appearance, signals and pages apart", () => {
  const labels = citationLabels([
    { citationKeys: ["k2", "page:u1"] },
    { citationKeys: ["k1", "k2"] },
  ]);
  expect([...labels]).toEqual([
    ["k2", "s1"],
    ["page:u1", "p1"],
    ["k1", "s2"],
  ]);
});
