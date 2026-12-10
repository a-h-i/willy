import { describe, expect, test } from "bun:test";
import {
  type JsonValue,
  type NodeTypeDefinition,
  PipelineDocSchema,
  PortSchema,
  pipelineDocSchemaFor,
} from "@willy/shared/engine";
import { z } from "zod";

type Edge = [string, string, string, string];

const edge = ([fromNode, fromPort, toNode, toPort]: Edge) => ({
  from: { node: fromNode, port: fromPort },
  to: { node: toNode, port: toPort },
});

const node = (id: string, type: string, config: JsonValue = {}) => ({ id, type, config });

/** start → check, check splits yes/no into a and b, both join at end. */
const diamond = {
  nodes: [
    { ...node("start", "fake.trigger"), position: { x: 0, y: 0 } },
    node("check", "fake.branch", { outcomes: ["yes", "no"] }),
    node("a", "fake.step", { tool: "dns" }),
    node("b", "fake.step", { tool: "http" }),
    node("end", "fake.step", { tool: "pages" }),
  ],
  edges: (
    [
      ["start", "out", "check", "in"],
      ["check", "yes", "a", "in"],
      ["check", "no", "b", "in"],
      ["a", "done", "end", "in"],
      ["b", "done", "end", "in"],
    ] as Edge[]
  ).map(edge),
};

const withEdges = (edges: Edge[]) => ({
  ...diamond,
  edges: [...diamond.edges, ...edges.map(edge)],
});

const trigger: NodeTypeDefinition<Record<string, never>> = {
  type: "fake.trigger",
  label: "Trigger",
  configSchema: z.object({}),
  inPorts: [],
  outPorts: () => ["out"],
  execution: "trigger",
};

const branch: NodeTypeDefinition<{ outcomes: string[] }> = {
  type: "fake.branch",
  label: "Branch",
  configSchema: z.object({ outcomes: z.array(PortSchema).min(1) }),
  inPorts: ["in"],
  outPorts: (config) => config.outcomes,
  execution: "inline",
};

const step: NodeTypeDefinition<{ tool: string }> = {
  type: "fake.step",
  label: "Step",
  configSchema: z.object({ tool: z.string() }),
  inPorts: ["in"],
  outPorts: () => ["done"],
  execution: "step",
};

const nodeTypes = new Map<string, NodeTypeDefinition>(
  [trigger, branch, step].map((def) => [def.type, def]),
);

const SaveSchema = pipelineDocSchemaFor(nodeTypes);

function issues(schema: z.ZodType, input: unknown) {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path, message: i.message })) ?? [];
}

describe("PipelineDocSchema", () => {
  test("accepts a linear doc, a fan-out with a join, and an empty doc", () => {
    const linear = { nodes: diamond.nodes.slice(0, 2), edges: diamond.edges.slice(0, 1) };
    expect(PipelineDocSchema.parse(linear)).toEqual(linear);
    expect(PipelineDocSchema.parse(diamond)).toEqual(diamond);
    expect(PipelineDocSchema.safeParse({ nodes: [], edges: [] }).success).toBe(true);
  });

  test("accepts a node type no registry knows", () => {
    const doc = { nodes: [node("x", "gone.type")], edges: [] };
    expect(PipelineDocSchema.safeParse(doc).success).toBe(true);
  });

  test("refuses a duplicate node id", () => {
    const doc = { ...diamond, nodes: [...diamond.nodes, node("a", "fake.step")] };
    expect(issues(PipelineDocSchema, doc)).toEqual([
      { path: ["nodes", 5, "id"], message: "duplicate node id a" },
    ]);
  });

  test("refuses an edge from or to a node that does not exist", () => {
    const doc = withEdges([
      ["ghost", "out", "a", "in"],
      ["a", "done", "nowhere", "in"],
    ]);
    expect(issues(PipelineDocSchema, doc)).toEqual([
      { path: ["edges", 5, "from", "node"], message: "no node ghost" },
      { path: ["edges", 6, "to", "node"], message: "no node nowhere" },
    ]);
  });

  test("refuses a duplicate edge", () => {
    expect(issues(PipelineDocSchema, withEdges([["a", "done", "end", "in"]]))).toEqual([
      { path: ["edges", 5], message: "duplicate edge" },
    ]);
  });

  test("refuses a cycle at the edge that closes it", () => {
    expect(issues(PipelineDocSchema, withEdges([["end", "done", "check", "in"]]))).toEqual([
      { path: ["edges", 5], message: "edge closes a cycle" },
    ]);
  });

  test("refuses a self-loop", () => {
    expect(issues(PipelineDocSchema, withEdges([["a", "done", "a", "in"]]))).toEqual([
      { path: ["edges", 5], message: "edge closes a cycle" },
    ]);
  });

  test("refuses a bad node id and port name under their fields", () => {
    const doc = {
      nodes: [node("bad id", "fake.step")],
      edges: [edge(["bad id", "Out", "bad id", "in"])],
    };
    const paths = issues(PipelineDocSchema, doc).map((i) => i.path);
    expect(paths).toContainEqual(["nodes", 0, "id"]);
    expect(paths).toContainEqual(["edges", 0, "from", "port"]);
  });

  test("refuses a doc over the node cap with the cap issue only", () => {
    const nodes = Array.from({ length: 201 }, (_, i) => node(`n${i}`, "fake.step"));
    const edges = nodes.slice(1).map((n, i) => edge([`n${i}`, "done", n.id, "in"]));
    expect(issues(PipelineDocSchema, { nodes, edges }).map((i) => i.path)).toEqual([["nodes"]]);
  });

  test("refuses a doc over the edge cap with the cap issue only", () => {
    const nodes = Array.from({ length: 50 }, (_, i) => node(`n${i}`, "fake.step"));
    const edges = Array.from({ length: 1001 }, (_, i) => edge([`n${i % 50}`, `p${i}`, "n0", "in"]));
    expect(issues(PipelineDocSchema, { nodes, edges }).map((i) => i.path)).toEqual([["edges"]]);
  });

  test("refuses a cycle in a part of the doc not connected to the rest", () => {
    const doc = {
      nodes: ["a", "b", "c", "d"].map((id) => node(id, "fake.step")),
      edges: (
        [
          ["a", "done", "b", "in"],
          ["c", "done", "d", "in"],
          ["d", "done", "c", "in"],
        ] as Edge[]
      ).map(edge),
    };
    expect(issues(PipelineDocSchema, doc)).toEqual([
      { path: ["edges", 2], message: "edge closes a cycle" },
    ]);
  });

  test("refuses a NUL in a node's config", () => {
    const doc = { nodes: [node("a", "fake.step", { tool: "x\u0000" })], edges: [] };
    expect(issues(PipelineDocSchema, doc).map((i) => i.path)).toEqual([["nodes", 0, "config"]]);
  });
});

describe("pipelineDocSchemaFor", () => {
  test("accepts a doc whose types, configs and ports the registry knows", () => {
    expect(SaveSchema.parse(diamond)).toEqual(diamond);
  });

  test("still refuses what the structural schema refuses", () => {
    expect(issues(SaveSchema, withEdges([["a", "done", "a", "in"]]))).toEqual([
      { path: ["edges", 5], message: "edge closes a cycle" },
    ]);
  });

  test("refuses an unknown node type, without port issues on its edges", () => {
    const doc = {
      ...diamond,
      nodes: diamond.nodes.map((n) => (n.id === "a" ? { ...n, type: "x.y" } : n)),
    };
    expect(issues(SaveSchema, doc)).toEqual([
      { path: ["nodes", 2, "type"], message: "unknown node type x.y" },
    ]);
  });

  test("refuses a config its node type refuses, under the node's config", () => {
    const doc = {
      ...diamond,
      nodes: diamond.nodes.map((n) =>
        n.id === "check" ? { ...n, config: { outcomes: ["Yes"] } } : n,
      ),
    };
    const paths = issues(SaveSchema, doc).map((i) => i.path);
    expect(paths).toContainEqual(["nodes", 1, "config", "outcomes", 0]);
  });

  test("refuses an edge from a port its node's config does not produce", () => {
    const doc = withEdges([["check", "maybe", "end", "in"]]);
    expect(issues(SaveSchema, doc)).toEqual([
      { path: ["edges", 5, "from", "port"], message: "check has no out port maybe" },
    ]);
  });

  test("refuses an edge into a port its node does not have", () => {
    const doc = withEdges([["a", "done", "b", "other"]]);
    expect(issues(SaveSchema, doc)).toEqual([
      { path: ["edges", 5, "to", "port"], message: "b has no in port other" },
    ]);
  });

  test("in a doc with trigger nodes, refuses a node with no in edge that is not a trigger", () => {
    const doc = {
      ...diamond,
      nodes: [...diamond.nodes, node("loose", "fake.step", { tool: "x" })],
    };
    expect(issues(SaveSchema, doc)).toEqual([
      {
        path: ["nodes", 5],
        message: "loose has no in edge; with trigger nodes, every node runs after one",
      },
    ]);
  });

  test("in a doc without trigger nodes, every node may be a root", () => {
    const doc = {
      nodes: [node("a", "fake.step", { tool: "x" }), node("b", "fake.step", { tool: "y" })],
      edges: [],
    };
    expect(SaveSchema.parse(doc)).toEqual(doc);
  });

  test("refuses an edge into a node with no in ports", () => {
    const doc = withEdges([["a", "done", "later", "in"]]);
    doc.nodes = [...doc.nodes, node("later", "fake.trigger")];
    expect(issues(SaveSchema, doc)).toEqual([
      { path: ["edges", 5, "to", "port"], message: "later has no in port in" },
    ]);
  });
});
