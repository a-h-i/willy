import { describe, expect, test } from "bun:test";
import { FindingSchema, NewEntitySchema, StepResultSchema } from "@willy/shared/engine";
import type { z } from "zod";

const finding = {
  kind: "company.headcount",
  value: { min: 10, max: 50, tags: ["a", null] },
  source: { url: "https://example.com/about", quote: "We are 30 people." },
  seenAt: "2026-12-10T10:00:00Z",
};

const ENTITY_ID = "0b6f1d2e-6a4c-4c41-9d4a-3e2b1c0a9f8e";

function issuePaths(schema: z.ZodType, input: unknown) {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => i.path) ?? [];
}

describe("FindingSchema", () => {
  test("accepts a finding with and without a subject", () => {
    expect(FindingSchema.parse(finding)).toEqual(finding);
    const { quote: _, ...source } = finding.source;
    expect(FindingSchema.safeParse({ ...finding, source }).success).toBe(true);
    for (const subject of [
      { type: "contact" as const, id: ENTITY_ID },
      { type: "company" as const, domain: "example.co.uk" },
    ]) {
      expect(FindingSchema.parse({ ...finding, subject }).subject).toEqual(subject);
    }
  });

  test("accepts a seenAt with an offset and a quote of 500 characters", () => {
    const at = { ...finding, seenAt: "2026-12-10T12:00:00+02:00" };
    expect(FindingSchema.safeParse(at).success).toBe(true);
    const long = { ...finding, source: { url: finding.source.url, quote: "x".repeat(500) } };
    expect(FindingSchema.safeParse(long).success).toBe(true);
  });

  test("refuses a finding without a source URL", () => {
    expect(issuePaths(FindingSchema, { ...finding, source: {} })).toEqual([["source", "url"]]);
  });

  test("refuses a source URL that is not http(s)", () => {
    for (const url of ["ftp://example.com/x", "example.com", "javascript:alert(1)"]) {
      const paths = issuePaths(FindingSchema, { ...finding, source: { url } });
      expect(paths).toEqual([["source", "url"]]);
    }
  });

  test("refuses a quote over 500 characters", () => {
    const long = { ...finding, source: { url: finding.source.url, quote: "x".repeat(501) } };
    expect(issuePaths(FindingSchema, long)).toEqual([["source", "quote"]]);
  });

  test("refuses a kind that is not lower-case dotted segments", () => {
    for (const kind of ["Fit", "1x", "a-b", "a.", "a..b", ".a", ""]) {
      expect(issuePaths(FindingSchema, { ...finding, kind })).toEqual([["kind"]]);
    }
  });

  test("refuses a seenAt that is not an ISO time", () => {
    expect(issuePaths(FindingSchema, { ...finding, seenAt: "yesterday" })).toEqual([["seenAt"]]);
  });

  test("refuses a subject domain that is not its own lower-case registrable domain", () => {
    for (const domain of ["www.example.com", "Example.com", "localhost", "1.2.3.4"]) {
      const paths = issuePaths(FindingSchema, { ...finding, subject: { type: "company", domain } });
      expect(paths).toContainEqual(["subject", "domain"]);
    }
  });

  test("refuses a subject that is neither a reference nor a company domain", () => {
    const paths = issuePaths(FindingSchema, { ...finding, subject: { type: "lead" } });
    expect(paths[0]?.[0]).toBe("subject");
  });

  test("refuses a NUL in a quote and in a value's strings and keys", () => {
    const quote = { ...finding, source: { url: finding.source.url, quote: "a\u0000b" } };
    expect(issuePaths(FindingSchema, quote)).toEqual([["source", "quote"]]);
    expect(issuePaths(FindingSchema, { ...finding, value: ["ok", "a\u0000"] })).toEqual([
      ["value"],
    ]);
    expect(issuePaths(FindingSchema, { ...finding, value: { "k\u0000": 1 } })).toEqual([["value"]]);
  });
});

describe("NewEntitySchema", () => {
  const entity = {
    type: "company" as const,
    domain: "github.com",
    name: "GitHub",
    findings: [finding],
  };

  test("accepts a company by its registrable domain, with or without a name", () => {
    expect(NewEntitySchema.parse(entity)).toEqual(entity);
    const { name: _, ...unnamed } = entity;
    expect(NewEntitySchema.safeParse(unnamed).success).toBe(true);
  });

  test("refuses an entity type other than company", () => {
    expect(issuePaths(NewEntitySchema, { ...entity, type: "contact" })).toEqual([["type"]]);
  });

  test("refuses a host that is not a registrable domain", () => {
    expect(issuePaths(NewEntitySchema, { ...entity, domain: "www.github.com" })).toEqual([
      ["domain"],
    ]);
  });

  test("refuses a NUL in the name", () => {
    expect(issuePaths(NewEntitySchema, { ...entity, name: "Git\u0000Hub" })).toEqual([["name"]]);
  });

  test("refuses a finding without a source URL under its index", () => {
    const bad = { ...entity, findings: [finding, { ...finding, source: {} }] };
    expect(issuePaths(NewEntitySchema, bad)).toEqual([["findings", 1, "source", "url"]]);
  });

  test("refuses a finding with a subject: an entity's findings are about that entity", () => {
    const about = { ...finding, subject: { type: "company" as const, domain: "example.com" } };
    expect(issuePaths(NewEntitySchema, { ...entity, findings: [about] })).toEqual([
      ["findings", 0, "subject"],
    ]);
  });
});

describe("StepResultSchema", () => {
  test("accepts findings alone, and with entities and usage", () => {
    expect(StepResultSchema.safeParse({ findings: [] }).success).toBe(true);
    const full = {
      findings: [finding],
      entities: [{ type: "company" as const, domain: "example.com", findings: [] }],
      usage: { inputTokens: 1200, outputTokens: 300, seconds: 4.5 },
    };
    expect(StepResultSchema.parse(full)).toEqual(full);
  });

  test("refuses a result without findings", () => {
    expect(issuePaths(StepResultSchema, {})).toEqual([["findings"]]);
  });

  test("refuses a finding without a source URL under its index", () => {
    const bad = { findings: [{ ...finding, source: { quote: "q" } }] };
    expect(issuePaths(StepResultSchema, bad)).toEqual([["findings", 0, "source", "url"]]);
  });

  test("refuses negative or fractional token counts", () => {
    const bad = { findings: [], usage: { inputTokens: -1, outputTokens: 1.5, seconds: -2 } };
    expect(issuePaths(StepResultSchema, bad)).toEqual([
      ["usage", "inputTokens"],
      ["usage", "outputTokens"],
      ["usage", "seconds"],
    ]);
  });
});
