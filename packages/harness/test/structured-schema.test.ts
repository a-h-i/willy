import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { structuredSchema } from "../src/connectors/structured-schema";

const ALLOWED = new Set([
  "type",
  "properties",
  "required",
  "items",
  "enum",
  "const",
  "anyOf",
  "allOf",
  "$ref",
  "$defs",
  "description",
  "format",
  "additionalProperties",
]);

const REFS = ["s1", "s2", "s3"];

/** A model answer schema with enums, nullable objects, optional fields and arrays. */
const SAMPLE = z.toJSONSchema(
  z.object({
    verdict: z.enum(["yes", "no", "unknown"]),
    citations: z.array(z.enum(REFS)).max(5),
    team_size: z
      .object({
        count: z.number().int().min(1),
        min: z.number().optional(),
        max: z.number().optional(),
      })
      .nullable(),
    headquarters: z
      .object({ country: z.string().length(2), city: z.string().optional() })
      .nullable(),
    notes: z.array(z.object({ text: z.string().max(200) })).max(3),
  }),
) as Record<string, unknown>;

const SCHEMAS: [string, Record<string, unknown>][] = [
  ["sample", SAMPLE],
  [
    "sample without refs",
    z.toJSONSchema(z.object({ verdict: z.enum(["yes", "no"]) })) as Record<string, unknown>,
  ],
];

function walk(
  node: unknown,
  visit: (key: string, value: unknown, owner: Record<string, unknown>) => void,
) {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const obj = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    visit(key, value, obj);
    if (key === "properties" || key === "$defs") {
      for (const child of Object.values(value as Record<string, unknown>)) walk(child, visit);
    } else if (key !== "enum" && key !== "const" && key !== "required") walk(value, visit);
  }
}

function objects(node: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  walk(node, (_k, _v, owner) => {
    if (owner.type === "object" && !found.includes(owner)) found.push(owner);
  });
  return found;
}

describe("structuredSchema", () => {
  test("every key in every answer schema is on the supported allowlist", () => {
    for (const [name, schema] of SCHEMAS) {
      walk(structuredSchema(schema), (key, value) => {
        expect(ALLOWED.has(key) ? key : `${name}: ${key}`).toBe(key);
        if (key === "additionalProperties") expect(value).toBe(false);
      });
    }
  });

  test("a schema with exclusiveMinimum, multipleOf, uniqueItems and additionalProperties true comes out clean", () => {
    const out = structuredSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: true,
      properties: {
        n: { type: "number", exclusiveMinimum: 0, multipleOf: 2, default: 1 },
        list: {
          type: "array",
          uniqueItems: true,
          minItems: 1,
          maxItems: 3,
          items: { type: "string", maxLength: 4 },
        },
      },
    });
    expect(out).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        n: { type: "number" },
        list: { type: "array", items: { type: "string" } },
      },
    });
  });

  test("items that match nothing become strings", () => {
    const out = structuredSchema({ type: "array", items: { not: {} } });
    expect(out).toEqual({ type: "array", items: { type: "string" } });
  });

  test("every object has additionalProperties false", () => {
    for (const [name, schema] of SCHEMAS) {
      const found = objects(structuredSchema(schema));
      expect(found.length, name).toBeGreaterThan(0);
      for (const o of found) expect(o.additionalProperties, name).toBe(false);
    }
  });

  test("enums, anyOf with null and required lists are kept", () => {
    const cleaned = structuredSchema(SAMPLE) as {
      properties: {
        verdict: { enum: string[] };
        team_size: { anyOf: Record<string, unknown>[] };
      };
    };
    const text = JSON.stringify(cleaned);
    for (const ref of REFS) expect(text).toContain(`"${ref}"`);
    expect(cleaned.properties.verdict.enum).toEqual(["yes", "no", "unknown"]);
    expect(cleaned.properties.team_size.anyOf).toContainEqual({ type: "null" });

    const required = new Map<string, string[]>();
    walk(cleaned, (k, v, owner) => {
      if (k === "required" && "count" in ((owner.properties as object) ?? {})) {
        required.set("team_size", v as string[]);
      }
    });
    const teamRequired = required.get("team_size") ?? [];
    expect(teamRequired).toContain("count");
    for (const omitted of ["min", "max"]) expect(teamRequired).not.toContain(omitted);

    const hqRequired: string[] = [];
    walk(cleaned, (k, v, owner) => {
      if (k === "required" && "city" in ((owner.properties as object) ?? {})) {
        hqRequired.push(...(v as string[]));
      }
    });
    expect(hqRequired).toContain("country");
    expect(hqRequired).not.toContain("city");
  });

  test("the input schema is not mutated", () => {
    for (const [, schema] of SCHEMAS) {
      const copy = structuredClone(schema);
      structuredSchema(schema);
      expect(schema).toEqual(copy);
    }
  });
});
