import { describe, expect, test } from "bun:test";
import { pipelineDocSchemaFor } from "@willy/shared/engine";
import { NODE_TYPES } from "@willy/shared/nodes";

const schema = pipelineDocSchemaFor(NODE_TYPES);

const edge = (from: string, to: string, port = "out") => ({
  from: { node: from, port },
  to: { node: to, port: "in" },
});

describe("the node catalogue", () => {
  test("a click into a branch on a boolean condition is accepted", () => {
    const doc = {
      nodes: [
        { id: "click", type: "click", config: {} },
        { id: "check", type: "branch", config: { condition: "view.size == 1" } },
      ],
      edges: [edge("click", "check")],
    };
    expect(schema.safeParse(doc).success).toBe(true);
  });

  test("a branch whose condition is not true or false is refused at its condition", () => {
    const doc = {
      nodes: [{ id: "check", type: "branch", config: { condition: "1 + 1" } }],
      edges: [],
    };
    const result = schema.safeParse(doc);
    expect(result.error?.issues.map((i) => i.path)).toContainEqual([
      "nodes",
      0,
      "config",
      "condition",
    ]);
  });

  test("an llm node whose prompt has an unclosed template is refused at its prompt", () => {
    const doc = {
      nodes: [
        {
          id: "ask",
          type: "llm",
          config: {
            connectors: ["llm:claude-code"],
            system: "",
            prompt: "Hello {{ entity.name",
            outputSchema: { type: "object" },
            findingMap: [],
          },
        },
      ],
      edges: [],
    };
    const result = schema.safeParse(doc);
    expect(result.error?.issues.map((i) => i.path)).toContainEqual([
      "nodes",
      0,
      "config",
      "prompt",
    ]);
  });
});
