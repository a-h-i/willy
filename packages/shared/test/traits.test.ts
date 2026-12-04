import { expect, test } from "bun:test";
import type { Rule } from "../src/rules";
import { readsTraits, traitFields } from "../src/traits";

const trait = (name: string, answer: string) => ({
  type: "trait",
  value: { trait: name, answer, sources: ["https://acme.io"] },
});

const factRule = (expr: string): Rule => ({
  kind: "fact",
  id: "r",
  label: "R",
  expr,
  effect: { points: 1 },
});

test("traitFields fills unknown and an empty list when no trait signal exists", () => {
  expect(traitFields([])).toEqual({
    seniorEngLead: "unknown",
    builtOnNoCode: "unknown",
    usesLlmApis: "unknown",
    compliance: [],
    incidents: "unknown",
    stage: "unknown",
    raisedRecently: "unknown",
    aiSpend: "unknown",
  });
});

test("traitFields reads each compliance pressure into the list", () => {
  const fields = traitFields([trait("compliance", "soc2"), trait("compliance", "gdpr_dpa")]);
  expect(fields.compliance).toEqual(["gdpr_dpa", "soc2"]);
});

test("traitFields reads a single answer and ignores other signal types", () => {
  const fields = traitFields([trait("usesLlmApis", "yes"), { type: "tech", value: { name: "x" } }]);
  expect(fields.usesLlmApis).toBe("yes");
  expect(fields.stage).toBe("unknown");
});

test("readsTraits is true for a fact rule naming a trait field and false for teamSize", () => {
  expect(readsTraits(factRule('company.usesLlmApis != "yes"'))).toBe(true);
  expect(readsTraits(factRule("company.teamSize > 10"))).toBe(false);
  expect(
    readsTraits({
      kind: "signal",
      id: "s",
      label: "S",
      filter: 's.type == "trait"',
      test: { op: "exists" },
      effect: { points: 1 },
    }),
  ).toBe(true);
  expect(
    readsTraits({
      kind: "signal",
      id: "s",
      label: "S",
      filter: 's.type == "tech" && s.value.name == "x"',
      test: { op: "exists" },
      effect: { points: 1 },
    }),
  ).toBe(false);
});

test("readsTraits catches bracket and spaced forms of a trait field", () => {
  for (const expr of [
    'company["stage"] == "seed"',
    "company['stage'] == 'seed'",
    'company . stage == "seed"',
    'company .\n stage == "seed"',
    'company [ "compliance" ] .size() > 0',
  ])
    expect(readsTraits(factRule(expr))).toBe(true);
  expect(readsTraits(factRule('company["teamSize"] > 10'))).toBe(false);
  const signal = (filter: string): Rule => ({
    kind: "signal",
    id: "s",
    label: "S",
    filter,
    test: { op: "exists" },
    effect: { points: 1 },
  });
  expect(readsTraits(signal('s.value["trait"] == "stage"'))).toBe(true);
  expect(readsTraits(signal("s . value . answer == 'yes'"))).toBe(true);
});
