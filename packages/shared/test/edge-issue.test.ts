import { describe, expect, test } from "bun:test";
import type { PipelineDoc } from "@willy/shared/engine";
import { edgeIssue } from "@willy/shared/nodes";

const node = (id: string, type = "rank") => ({ id, type, config: {} });
const edge = (from: string, to: string, fromPort = "out", toPort = "in") => ({
  from: { node: from, port: fromPort },
  to: { node: to, port: toPort },
});

describe("whether a new edge may be drawn", () => {
  test("an edge between two free ports is allowed, whatever the nodes' config says", () => {
    const doc: PipelineDoc = {
      nodes: [node("a", "click"), { id: "b", type: "branch", config: { condition: "1 + 1" } }],
      edges: [],
    };
    expect(edgeIssue(doc, edge("a", "b"))).toBeNull();
  });

  test("an edge closing a cycle is refused even when the cycle check blames an older edge", () => {
    const doc: PipelineDoc = {
      nodes: [node("a"), node("b"), node("c")],
      edges: [edge("b", "c"), edge("a", "b")],
    };
    expect(edgeIssue(doc, edge("c", "a"))).toBe("This edge would close a loop.");
  });

  test("an edge that is already drawn is refused", () => {
    const doc: PipelineDoc = { nodes: [node("a"), node("b")], edges: [edge("a", "b")] };
    expect(edgeIssue(doc, edge("a", "b"))).toBe("These two ports are already connected.");
  });

  test("an edge into a start node or from a port its node lacks is refused", () => {
    const doc: PipelineDoc = {
      nodes: [node("click", "click"), node("check", "branch"), node("rank")],
      edges: [],
    };
    expect(edgeIssue(doc, edge("rank", "click"))).toBe("click starts runs and takes no edge in.");
    expect(edgeIssue(doc, edge("check", "rank", "maybe"))).toBe("check has no out port maybe.");
    expect(edgeIssue(doc, edge("check", "rank", "true"))).toBeNull();
    expect(edgeIssue(doc, edge("check", "rank", "true", "side"))).toBe("rank has no in port side.");
  });

  test("an edge from a node to itself is refused", () => {
    const doc: PipelineDoc = { nodes: [node("a")], edges: [] };
    expect(edgeIssue(doc, edge("a", "a"))).toBe("This edge would close a loop.");
  });
});
