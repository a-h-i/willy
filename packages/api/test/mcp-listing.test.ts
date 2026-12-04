import { describe, expect, test } from "bun:test";
import { listedTool, TOOLS } from "../src/mcp/registry";

type Schema = {
  properties?: Record<string, Schema>;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  $ref?: string;
  $defs?: Record<string, Schema>;
  description?: string;
};

/** The paths of every property under the schema that has no description, following $ref into the root's $defs. */
function undescribed(schema: Schema, root: Schema, path = ""): string[] {
  const target = schema.$ref
    ? (root.$defs?.[schema.$ref.split("/").at(-1) ?? ""] ?? schema)
    : schema;
  const branches = [...(target.anyOf ?? []), ...(target.oneOf ?? []), ...(target.allOf ?? [])];
  return [
    ...Object.entries(target.properties ?? {}).flatMap(([name, prop]) => [
      ...(prop.description || prop.$ref ? [] : [`${path}.${name}`]),
      ...undescribed(prop, root, `${path}.${name}`),
    ]),
    ...(target.items ? undescribed(target.items, root, `${path}[]`) : []),
    ...branches.flatMap((b) => undescribed(b, root, path)),
  ];
}

describe("the listed tool schemas", () => {
  test("every property of every tool's input has a description", () => {
    for (const tool of TOOLS) {
      const schema = listedTool(tool).inputSchema as Schema;
      expect({ tool: tool.name, missing: undescribed(schema, schema) }).toEqual({
        tool: tool.name,
        missing: [],
      });
    }
  });

  test("save_services lists the rule schema once", () => {
    const listed = JSON.stringify(
      listedTool(TOOLS.find((t) => t.name === "save_services") as never),
    );

    expect(listed.match(/true when the rule matches/g)).toHaveLength(1);
  });

  test("save_services tells rule authors how matches() works", () => {
    const listed = JSON.stringify(
      listedTool(TOOLS.find((t) => t.name === "save_services") as never),
    );

    expect(listed).toContain("lowerAscii().matches(");
    expect(listed).toContain("(?i)");
  });
});
