import { beforeAll, describe, expect, mock, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PipelineDetail, PipelineDoc } from "@willy/shared/engine";
import { edgeKey, useDraft } from "../src/pipelines/editor/use-draft";
import { PipelineEditScreen, PipelineNewScreen } from "../src/routes/pipeline-editor";
import { PipelineScreen, PipelinesScreen } from "../src/routes/pipelines";
import { renderWithClient, reply } from "./helpers";
import { mockReactFlow } from "./react-flow";
import { PIPELINE_ID } from "./run-fixtures";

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

const toolDeclaration = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  version: "1",
  description: `Runs ${name}.`,
  inputSchema: { type: "object", properties: { domain: { type: "string" } } },
  sideEffect: false,
  ...over,
});

const offered = (capability: string, over: Record<string, unknown> = {}) => ({
  capability,
  kind: capability.startsWith("tool:") ? "tool" : "connector",
  tool: null,
  live: true,
  lastOfferedAt: new Date().toISOString(),
  ...over,
});

const CAPABILITIES = [
  offered("tool:enrich.dns", { tool: toolDeclaration("enrich.dns") }),
  offered("tool:crm.push", {
    tool: toolDeclaration("crm.push", { sideEffect: true }),
    live: false,
    lastOfferedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  }),
  offered("llm:ollama:qwen3:32b"),
];

const STORED: PipelineDoc = {
  nodes: [
    { id: "click", type: "click", config: {}, position: { x: 0, y: 0 } },
    { id: "output", type: "output", config: {}, position: { x: 240, y: 0 } },
  ],
  edges: [{ from: { node: "click", port: "out" }, to: { node: "output", port: "in" } }],
};

const stored = (over: Partial<PipelineDetail> = {}): PipelineDetail => ({
  id: PIPELINE_ID,
  name: "Find fits",
  version: 4,
  updatedAt: "2026-12-02T10:00:00.000Z",
  doc: STORED,
  versions: [{ version: 4, createdAt: "2026-12-02T10:00:00.000Z" }],
  ...over,
});

function fakeEditor(over: { detail?: PipelineDetail } = {}) {
  const put = mock(async (_request?: unknown) => reply(200, stored({ version: 5 })));
  const post = mock(async (_request?: unknown) => reply(201, stored({ version: 1 })));
  return {
    put,
    post,
    pipelines: {
      $get: mock(async () => reply(200, [])),
      $post: post,
      ":id": {
        $get: mock(async () => reply(200, over.detail ?? stored())),
        $put: put,
        counts: { $get: mock(async () => reply(200, { version: 5, active: [], nodes: [] })) },
        runs: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
      },
    },
    workers: { capabilities: { $get: mock(async () => reply(200, CAPABILITIES)) } },
    services: { $get: mock(async () => reply(200, [])) },
  };
}

function renderEditor(fake: object, path: string) {
  const root = createRootRoute();
  const route = (p: string, component: () => React.ReactNode) =>
    createRoute({ getParentRoute: () => root, path: p, component });
  const router = createRouter({
    routeTree: root.addChildren([
      route("/pipelines", PipelinesScreen),
      route("/pipelines/new", PipelineNewScreen),
      route("/pipelines/$id/edit", PipelineEditScreen),
      route("/pipelines/$id", PipelineScreen),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithClient(<RouterProvider router={router} />, fake);
  return router;
}

const NEW = "/pipelines/new";
const EDIT = `/pipelines/${PIPELINE_ID}/edit`;

/** Presses a button with the keyboard, as a person who tabs to it does. */
async function press(button: HTMLElement) {
  button.focus();
  await userEvent.setup().keyboard("{Enter}");
}

describe("the editor's canvas and palette", () => {
  beforeAll(mockReactFlow);

  test("adds a node from the palette by keyboard and selects it", async () => {
    renderEditor(fakeEditor(), NEW);
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await press(within(palette).getByRole("button", { name: /^Fit/ }));

    const canvas = await screen.findByRole("region", { name: "Pipeline canvas" });
    await waitFor(() => expect(within(canvas).getByText("fit-1")).toBeTruthy());
    expect(within(canvas).getByText("Fit")).toBeTruthy();
  });

  test("offers the tools and models workers offer, and a tool adds a node with that tool", async () => {
    renderEditor(fakeEditor(), NEW);
    const palette = await screen.findByRole("navigation", { name: "Palette" });

    expect(await within(palette).findByText("Tools workers offer")).toBeTruthy();
    expect(within(palette).getByText("offline · last offered 3h ago · side effect")).toBeTruthy();
    expect(within(palette).getByText("llm:ollama:qwen3:32b")).toBeTruthy();
    await press(within(palette).getByRole("button", { name: /enrich\.dns/ }));

    const canvas = await screen.findByRole("region", { name: "Pipeline canvas" });
    await waitFor(() => expect(within(canvas).getByText("tool-1")).toBeTruthy());
  });

  test("opens a saved pipeline with its nodes, and Delete removes the selected node", async () => {
    renderEditor(fakeEditor(), EDIT);
    const canvas = await screen.findByRole("region", { name: "Pipeline canvas" });
    await waitFor(() => expect(within(canvas).getByText("output")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(within(canvas).getByLabelText("Output output"));
    await user.keyboard("{Delete}");
    await waitFor(() => expect(within(canvas).queryByText("output")?.textContent).toBeUndefined());
    expect(within(canvas).getByText("click")).toBeTruthy();
  });
});

describe("getting to the editor", () => {
  test("the pipelines list offers New pipeline and a pipeline page offers Edit", async () => {
    const fake = fakeEditor();
    const list = renderEditor(fake, "/pipelines");
    const create = await screen.findByRole("link", { name: "New pipeline" });
    expect(create.getAttribute("href")).toBe("/pipelines/new");
    await list.navigate({ to: "/pipelines/$id", params: { id: PIPELINE_ID }, search: {} });
    const edit = await screen.findByRole("link", { name: "Edit" });
    expect(edit.getAttribute("href")).toBe(EDIT);
  });
});
