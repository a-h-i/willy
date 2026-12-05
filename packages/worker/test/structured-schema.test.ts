import { describe, expect, test } from "bun:test";
import {
  FACTS_OUTPUT_SCHEMA,
  fitOutputSchemaV3,
  TRAITS,
  TRAITS_OUTPUT_SCHEMA,
} from "@willy/shared";
import { z } from "zod";
import { structuredSchema } from "../src/llm/structured-schema";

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

const fitSchemas: [string, Record<string, unknown>][] = [
  [0, 3].flatMap((targets) =>
    [REFS, []].map((refs): [string, Record<string, unknown>] => [
      `fit ${refs.length} refs ${targets} targets`,
      z.toJSONSchema(fitOutputSchemaV3(refs, targets)) as Record<string, unknown>,
    ]),
  ),
].flat() as [string, Record<string, unknown>][];

const SHARED: [string, Record<string, unknown>][] = [
  ...fitSchemas,
  ["traits", TRAITS_OUTPUT_SCHEMA],
  ["facts", FACTS_OUTPUT_SCHEMA],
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
  test("every key in every shared schema is on the supported allowlist", () => {
    for (const [name, schema] of SHARED) {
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
    for (const [name, schema] of SHARED) {
      const found = objects(structuredSchema(schema));
      expect(found.length, name).toBeGreaterThan(0);
      for (const o of found) expect(o.additionalProperties, name).toBe(false);
    }
  });

  test("enums, anyOf with null and required lists are kept", () => {
    const fit = JSON.stringify(structuredSchema(z.toJSONSchema(fitOutputSchemaV3(REFS, 0))));
    for (const ref of REFS) expect(fit).toContain(`"${ref}"`);

    const traits = structuredSchema(TRAITS_OUTPUT_SCHEMA) as {
      properties: Record<string, { properties: { value: unknown } }>;
    };
    const original = TRAITS_OUTPUT_SCHEMA as typeof traits;
    for (const name of TRAITS) {
      expect(traits.properties[name]?.properties.value).toEqual(
        original.properties[name]?.properties.value,
      );
    }

    const cleaned = structuredSchema(FACTS_OUTPUT_SCHEMA) as {
      properties: { team_size: { anyOf: Record<string, unknown>[] } };
    };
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
    for (const [, schema] of SHARED) {
      const copy = structuredClone(schema);
      structuredSchema(schema);
      expect(schema).toEqual(copy);
    }
  });
});
