import { describe, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import type { PipelineDoc } from "@willy/shared/engine";
import { edgeKey, useDraft } from "../src/pipelines/editor/use-draft";

const empty: PipelineDoc = { nodes: [], edges: [] };
const at = { x: 10, y: 20 };

describe("the draft", () => {
  test("adds nodes with the next free id of their type and an empty config", () => {
    const { result } = renderHook(() => useDraft({ name: "P", doc: empty }));
    act(() => result.current.addNode("fit", at));
    act(() => result.current.addNode("fit", at));
    act(() => result.current.removeNode("fit-1"));
    act(() => result.current.addNode("fit", at));
    expect(result.current.draft.doc.nodes.map((n) => n.id)).toEqual(["fit-2", "fit-1"]);
    expect(result.current.draft.doc.nodes[0]).toEqual({
      id: "fit-2",
      type: "fit",
      config: {},
      position: at,
    });
  });

  test("moves a node, and removing a node takes its edges with it", () => {
    const { result } = renderHook(() => useDraft({ name: "P", doc: empty }));
    act(() => result.current.addNode("click", at));
    act(() => result.current.addNode("output", at));
    act(() =>
      result.current.connect({
        from: { node: "click-1", port: "out" },
        to: { node: "output-1", port: "in" },
      }),
    );
    act(() => result.current.moveNode("output-1", { x: 1, y: 2 }));
    expect(result.current.draft.doc.nodes[1]?.position).toEqual({ x: 1, y: 2 });
    act(() => result.current.removeNode("click-1"));
    expect(result.current.draft.doc.edges).toEqual([]);
  });

  test("a changed draft is unsaved until it is marked saved", () => {
    const { result } = renderHook(() => useDraft({ name: "P", doc: empty }));
    expect(result.current.unsaved).toBe(false);
    act(() => result.current.setName("Q"));
    expect(result.current.unsaved).toBe(true);
    act(() => result.current.markSaved());
    expect(result.current.unsaved).toBe(false);
  });

  test("sorts issues by node id, by edge key and the rest", () => {
    const { result } = renderHook(() => useDraft({ name: " ", doc: empty }));
    act(() => result.current.addNode("branch", at));
    act(() => result.current.addNode("click", at));
    const loop = {
      from: { node: "branch-1", port: "true" },
      to: { node: "branch-1", port: "in" },
    };
    act(() => result.current.connect(loop));
    const { problems } = result.current;
    expect(problems.nodes.get("branch-1")?.map((p) => p.field)).toContain("condition");
    expect(problems.edges.get(edgeKey(loop))).toEqual(["edge closes a cycle"]);
    expect(problems.other).toEqual(["The name is required."]);
    expect(problems.count).toBe(
      [...problems.nodes.values()].flat().length + 1 + problems.other.length,
    );
  });

  test("a fixed config clears its issue", () => {
    const { result } = renderHook(() => useDraft({ name: "P", doc: empty }));
    act(() => result.current.addNode("branch", at));
    act(() => result.current.setConfig("branch-1", { condition: "true" }));
    expect(result.current.problems.nodes.get("branch-1")).toBeUndefined();
  });

  test("a rerender with another initial draft keeps the draft", () => {
    const { result, rerender } = renderHook(({ name }) => useDraft({ name, doc: empty }), {
      initialProps: { name: "P" },
    });
    act(() => result.current.setName("Mine"));
    rerender({ name: "Refetched" });
    expect(result.current.draft.name).toBe("Mine");
  });
});
