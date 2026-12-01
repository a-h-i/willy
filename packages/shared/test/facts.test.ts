import { expect, test } from "bun:test";
import { companyFacts, regionOf, teamSizeBand } from "../src/facts";

test('region of "Germany", "DE", "Remote", "United States of America"', () => {
  expect(regionOf({ country: "Germany" })).toBe("europe");
  expect(regionOf({ country: "DE" })).toBe("europe");
  expect(regionOf({ regions: ["Remote"] })).toBe("remote");
  expect(regionOf({ country: "United States of America" })).toBe("us_canada");
  expect(regionOf({ country: "Japan" })).toBe("other");
  expect(regionOf({})).toBeUndefined();
});

test("company facts take max team size and the best region across sources", () => {
  const facts = companyFacts([
    { facts: { teamSize: 4, country: "Canada", isHiring: false } },
    { facts: { teamSize: 12, regions: ["Remote"], isHiring: true } },
    { facts: { country: "Sweden" } },
  ]);
  expect(facts).toEqual({ teamSize: 12, region: "europe", isHiring: true });
  expect(companyFacts([{ facts: { isHiring: false } }]).isHiring).toBe(false);
  expect(companyFacts([{ facts: {} }])).toEqual({});
});

test("foundedYear comes from a YC batch only", () => {
  const posted = "2023-03-01T00:00:00.000Z";
  expect(
    companyFacts([
      { facts: { postedAt: "2020-01-01T00:00:00.000Z" } },
      { facts: { batch: "Winter 2023", postedAt: posted } },
      { facts: { batch: "Summer 2024", postedAt: "2024-06-01T00:00:00.000Z" } },
    ]).foundedYear,
  ).toBe(2023);
  expect(companyFacts([{ facts: { postedAt: posted } }]).foundedYear).toBeUndefined();
});

test("team size bands at 10/11/50/51/200/201", () => {
  expect([10, 11, 50, 51, 200, 201].map(teamSizeBand)).toEqual([
    "1-10",
    "11-50",
    "11-50",
    "51-200",
    "51-200",
    "201+",
  ]);
  expect(teamSizeBand()).toBe("unknown");
});
