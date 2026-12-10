import { expect, test } from "bun:test";
import { CandidateSchema } from "../src/companies";
import { FiltersSchema, SourceConfigSchemas } from "../src/plugins";

test("candidate facts reject unknown keys", () => {
  const candidate = {
    name: "Acme",
    url: null,
    domain: "acme.io",
    sourceUrl: "https://x.test",
    facts: {},
  } as const;
  expect(CandidateSchema.safeParse(candidate).success).toBe(true);
  expect(CandidateSchema.safeParse({ ...candidate, facts: { bogus: 1 } }).success).toBe(false);
});

test("list source config requires name and domain columns", () => {
  const config = {
    url: "https://x.test/l.md",
    format: "markdown" as const,
    columns: { name: "Name", domain: "Site" },
  } as const;
  expect(SourceConfigSchemas.list.parse(config).extraColumns).toEqual([]);
  expect(SourceConfigSchemas.list.safeParse({ ...config, columns: { name: "Name" } }).success).toBe(
    false,
  );
});

test("list source config rejects blank column names", () => {
  const config = {
    url: "https://x.test/l.md",
    format: "markdown" as const,
    columns: { name: "Name", domain: "Site" },
  };
  for (const columns of [
    { ...config.columns, domain: "" },
    { ...config.columns, domain: "   " },
    { ...config.columns, name: "" },
    { ...config.columns, country: "" },
  ]) {
    expect(SourceConfigSchemas.list.safeParse({ ...config, columns }).success).toBe(false);
  }
});

test("filters default to team size 50 and excluding inactive and acquired", () => {
  const f = FiltersSchema.parse({ regionsInclude: [], regionsExclude: [], maxAgeDays: null });
  expect(f.maxTeamSize).toBe(50);
  expect(f.excludeStatuses).toEqual(["inactive", "acquired"]);
});
