import { describe, expect, test } from "bun:test";
import type { Candidate, Filters } from "@willy/shared";
import { evaluate } from "../src/companies/filters";

const now = new Date("2026-06-01T00:00:00Z");

const open: Filters = {
  maxTeamSize: null,
  regionsInclude: [],
  regionsExclude: [],
  maxAgeDays: null,
  excludeStatuses: [],
};

function candidate(
  facts: Candidate["facts"] = {},
  url: string | null = "https://acme.example",
): Candidate {
  return { name: "Acme", url, domain: null, sourceUrl: "https://src.example", facts, tenders: [] };
}

describe("evaluate", () => {
  test("passes with no filters and no facts", () => {
    expect(evaluate(candidate(), open, [], now)).toEqual({ pass: true });
  });

  test("blocklisted by registrable domain", () => {
    expect(
      evaluate(candidate({}, "https://www.acme.example/x"), open, ["acme.example"], now),
    ).toEqual({
      pass: false,
      reason: "blocklisted",
    });
  });

  test("blocklist uses the domain field before the url", () => {
    const c = { ...candidate({}, "https://other.example"), domain: "acme.example" };
    expect(evaluate(c, open, ["acme.example"], now)).toEqual({
      pass: false,
      reason: "blocklisted",
    });
  });

  test("blocklist entries are resolved to registrable domains", () => {
    expect(evaluate(candidate(), open, ["https://www.acme.example"], now)).toEqual({
      pass: false,
      reason: "blocklisted",
    });
  });

  test("an empty domain falls back to the url", () => {
    const c = { ...candidate(), domain: "" };
    expect(evaluate(c, open, ["acme.example"], now)).toEqual({
      pass: false,
      reason: "blocklisted",
    });
  });

  test("blocklist does not apply when the domain does not resolve", () => {
    expect(evaluate(candidate({}, null), open, ["acme.example"], now)).toEqual({ pass: true });
  });

  test("status_excluded is case-insensitive", () => {
    const f = { ...open, excludeStatuses: ["Inactive"] };
    expect(evaluate(candidate({ status: "INACTIVE" }), f, [], now)).toEqual({
      pass: false,
      reason: "status_excluded",
    });
  });

  test("team_too_large", () => {
    const f = { ...open, maxTeamSize: 50 };
    expect(evaluate(candidate({ teamSize: 51 }), f, [], now)).toEqual({
      pass: false,
      reason: "team_too_large",
    });
    expect(evaluate(candidate({ teamSize: 50 }), f, [], now)).toEqual({ pass: true });
  });

  test("unknown team size passes", () => {
    expect(evaluate(candidate(), { ...open, maxTeamSize: 5 }, [], now)).toEqual({ pass: true });
  });

  test("region_excluded matches regions and country", () => {
    const f = { ...open, regionsExclude: ["us"] };
    expect(evaluate(candidate({ country: "US" }), f, [], now)).toEqual({
      pass: false,
      reason: "region_excluded",
    });
    expect(evaluate(candidate({ regions: [" Us "] }), f, [], now)).toEqual({
      pass: false,
      reason: "region_excluded",
    });
  });

  test("region include matches case-insensitively", () => {
    const f = { ...open, regionsInclude: ["Europe"] };
    expect(evaluate(candidate({ regions: ["europe"] }), f, [], now)).toEqual({ pass: true });
    expect(evaluate(candidate({ country: "EUROPE" }), f, [], now)).toEqual({ pass: true });
  });

  test("region_not_included when facts match none", () => {
    const f = { ...open, regionsInclude: ["europe"] };
    expect(evaluate(candidate({ regions: ["asia"] }), f, [], now)).toEqual({
      pass: false,
      reason: "region_not_included",
    });
  });

  test("region include is exact, not substring", () => {
    const f = { ...open, regionsInclude: ["us"] };
    expect(evaluate(candidate({ regions: ["russia"] }), f, [], now)).toEqual({
      pass: false,
      reason: "region_not_included",
    });
  });

  test("unknown regions pass an include filter", () => {
    expect(evaluate(candidate(), { ...open, regionsInclude: ["europe"] }, [], now)).toEqual({
      pass: true,
    });
  });

  test("maxAgeDays uses postedAt", () => {
    const f = { ...open, maxAgeDays: 30 };
    expect(evaluate(candidate({ postedAt: "2026-04-01T00:00:00Z" }), f, [], now)).toEqual({
      pass: false,
      reason: "too_old",
    });
    expect(evaluate(candidate({ postedAt: "2026-05-15T00:00:00Z" }), f, [], now)).toEqual({
      pass: true,
    });
    expect(evaluate(candidate(), f, [], now)).toEqual({ pass: true });
  });

  test("checks run in a fixed order", () => {
    const f = { ...open, maxTeamSize: 5, excludeStatuses: ["dead"] };
    const c = candidate({ teamSize: 99, status: "dead" });
    expect(evaluate(c, f, [], now)).toEqual({ pass: false, reason: "status_excluded" });
    expect(evaluate(c, f, ["acme.example"], now)).toEqual({ pass: false, reason: "blocklisted" });
  });
});
