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

test("web citations label w1 in order of first appearance", () => {
  const labels = citationLabels([
    { citationKeys: ["web:ab", "s:1"] },
    { citationKeys: ["web:cd", "web:ab"] },
  ]);
  expect([...labels]).toEqual([
    ["web:ab", "w1"],
    ["s:1", "s1"],
    ["web:cd", "w2"],
  ]);
});
