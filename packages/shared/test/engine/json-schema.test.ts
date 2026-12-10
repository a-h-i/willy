import { describe, expect, test } from "bun:test";
import { compileJsonSchema } from "@willy/shared/engine";

describe("compileJsonSchema", () => {
  test("a schema that compiles validates and refuses values", () => {
    const compiled = compileJsonSchema({
      type: "object",
      properties: { domain: { type: "string" } },
      required: ["domain"],
    });
    if (!compiled.ok) throw new Error(compiled.error);
    expect(compiled.schema.safeParse({ domain: "example.com" }).success).toBe(true);
    const refused = compiled.schema.safeParse({ domain: 3 });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.path).toEqual(["domain"]);
  });

  test("a schema zod refuses is an error with the reason, not a throw", () => {
    const compiled = compileJsonSchema({ type: "object", not: { required: ["b"] } });
    expect(compiled.ok).toBe(false);
    if (!compiled.ok) expect(compiled.error.length).toBeGreaterThan(0);
  });
});
