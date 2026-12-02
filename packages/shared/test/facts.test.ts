import { expect, test } from "bun:test";
import {
  companyFacts,
  type FactSignal,
  regionOf,
  regionOfCountry,
  teamSizeBand,
} from "../src/facts";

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

const provenance = { provider: "site" as const, sources: ["https://acme.example/about"] };
const sizeSignal = (count: number): FactSignal => ({
  type: "team_size",
  value: { count, ...provenance },
});

test("a team size signal wins over the source columns; without one the largest source value stands", () => {
  const sources = [{ facts: { teamSize: 12 } }, { facts: { teamSize: 30 } }];
  expect(companyFacts(sources, [sizeSignal(2000)]).teamSize).toBe(2000);
  expect(companyFacts(sources).teamSize).toBe(30);
});

test("a founded signal wins over the batch year", () => {
  const sources = [{ facts: { batch: "Winter 2023", postedAt: "2023-03-01T00:00:00.000Z" } }];
  expect(
    companyFacts(sources, [{ type: "founded", value: { year: 2015, ...provenance } }]).foundedYear,
  ).toBe(2015);
});

test("the headquarters country comes from the headquarters signal", () => {
  expect(
    companyFacts([], [{ type: "headquarters", value: { country: "PT", ...provenance } }]).hqCountry,
  ).toBe("PT");
  expect(companyFacts([]).hqCountry).toBeUndefined();
});

test("the HQ country's region applies only when no source names a region", () => {
  const hq: FactSignal[] = [{ type: "headquarters", value: { country: "PT", ...provenance } }];
  expect(companyFacts([{ facts: {} }], hq).region).toBe("europe");
  expect(companyFacts([{ facts: { country: "United States" } }], hq).region).toBe("us_canada");
});

test("region of a country code", () => {
  expect(["PT", "GB", "US", "CA", "BR"].map(regionOfCountry)).toEqual([
    "europe",
    "europe",
    "us_canada",
    "us_canada",
    "other",
  ]);
});
