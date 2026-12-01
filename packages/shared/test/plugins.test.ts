import { expect, test } from "bun:test";
import { CandidateSchema } from "../src/companies";
import { JOBS } from "../src/jobs";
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

test("enrich_github requires cred:github and job:enrich_github", () => {
  expect(JOBS.enrich_github.requires).toEqual(["net", "cred:github", "job:enrich_github"]);
});

test("source_run payload keeps each kind's config and rejects a mismatched one", () => {
  const sourceId = crypto.randomUUID();
  const hn = { sourceId, kind: "hn", config: { mode: "show_hn" } } as const;
  const list = {
    sourceId,
    kind: "list" as const,
    config: {
      url: "https://x.test/l.md",
      format: "markdown" as const,
      columns: { name: "Name", domain: "Site" },
      extraColumns: [],
    },
  };
  expect(JOBS.source_run.payload.parse(hn)).toEqual(hn);
  expect(JOBS.source_run.payload.parse(list)).toEqual(list);
  expect(JOBS.source_run.payload.safeParse({ sourceId, kind: "hn", config: {} }).success).toBe(
    false,
  );
});
