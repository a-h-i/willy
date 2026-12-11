import { beforeAll, describe, expect, mock, test } from "bun:test";
import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
  RouterProvider,
} from "@tanstack/react-router";
import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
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

const service = (slug: string, name: string, active = true) => ({
  slug,
  name,
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  active,
  activatedAt: null,
  updatedAt: "2026-12-01T10:00:00.000Z",
  updatedBy: null,
  updatedVia: null,
  profiles: [],
});

const SERVICES = [
  service("cloud", "Cloud migration"),
  service("ai", "AI assistants"),
  service("old", "Retired service", false),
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

const tool = (id: string) => ({ id, type: "tool", config: { tool: "enrich.dns", input: {} } });
const wire = (from: string, to: string) => ({
  from: { node: from, port: "out" },
  to: { node: to, port: "in" },
});

/** click feeds t1, t1 feeds t2, and t3 is on its own. */
const CHAIN: PipelineDoc = {
  nodes: [{ id: "click", type: "click", config: {} }, tool("t1"), tool("t2"), tool("t3")],
  edges: [wire("click", "t1"), wire("t1", "t2")],
};

function fakeEditor(over: { detail?: PipelineDetail; list?: unknown[] } = {}) {
  const put = mock(async (_request?: unknown) => reply(200, stored({ version: 5 })));
  const post = mock(async (_request?: unknown) => reply(201, stored({ version: 1 })));
  return {
    put,
    post,
    pipelines: {
      $get: mock(async () => reply(200, over.list ?? [])),
      $post: post,
      ":id": {
        $get: mock(async () => reply(200, over.detail ?? stored())),
        $put: put,
        counts: { $get: mock(async () => reply(200, { version: 5, active: [], nodes: [] })) },
        runs: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
      },
    },
    workers: { capabilities: { $get: mock(async () => reply(200, CAPABILITIES)) } },
    services: { $get: mock(async () => reply(200, SERVICES)) },
  };
}

function renderEditor(
  fake: object,
  path: string,
  history: RouterHistory = createMemoryHistory({ initialEntries: [path] }),
) {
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
    history,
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
    expect(screen.getByText("Added tool-1.").getAttribute("role")).toBe("status");
  });

  test("Backspace removes the selected node, and neither key does from the Not fitted line", async () => {
    const fitted: PipelineDoc = {
      nodes: [
        ...STORED.nodes,
        {
          id: "fit-cloud",
          type: "fit",
          config: { service: "cloud", connectors: ["llm:ollama:qwen3:32b"] },
          position: { x: 480, y: 0 },
        },
      ],
      edges: STORED.edges,
    };
    renderEditor(fakeEditor({ detail: stored({ doc: fitted }) }), EDIT);
    const canvas = await screen.findByRole("region", { name: "Pipeline canvas" });
    await waitFor(() => expect(within(canvas).getByText("output")).toBeTruthy());
    const user = userEvent.setup();

    await user.click(within(canvas).getByLabelText("Output output"));
    const addFit = await screen.findByRole("button", { name: /Add fit node for AI assistants/ });
    addFit.focus();
    await user.keyboard("{Delete}");
    await user.keyboard("{Backspace}");
    expect(within(canvas).getByText("output")).toBeTruthy();

    await user.click(within(canvas).getByLabelText("Output output"));
    await user.keyboard("{Backspace}");
    await waitFor(() => expect(within(canvas).queryByText("output")?.textContent).toBeUndefined());
  });

  test("a new node takes the lowest free id of its type", async () => {
    renderEditor(fakeEditor(), NEW);
    const user = userEvent.setup();
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    const output = within(palette).getByRole("button", { name: /^Output/ });
    await user.click(output);
    await user.click(output);
    await user.click(await cardOf("Output output-1"));
    await user.click(
      within(await panelOf("output-1")).getByRole("button", { name: "Remove node" }),
    );
    await user.click(output);

    expect(await panelOf("output-1")).toBeTruthy();
    expect(await cardOf("Output output-2")).toBeTruthy();
  });

  test("fixing a node's config clears its issue", async () => {
    renderEditor(fakeEditor(), NEW);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Pipeline name"), "Fixed");
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await user.click(within(palette).getByRole("button", { name: /^Branch/ }));
    expect(
      within(await problemsList()).getByRole("button", { name: /^branch-1\.condition/ }),
    ).toBeTruthy();

    await user.type(within(await panelOf("branch-1")).getByLabelText("Condition"), "true");
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /^branch-1\.condition/ })?.textContent,
      ).toBeUndefined(),
    );
  });

  test("says when no worker has offered a tool or a model yet", async () => {
    const fake = fakeEditor();
    fake.workers.capabilities.$get = mock(async () => reply(200, []));
    renderEditor(fake, NEW);
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    expect(await within(palette).findByText("No worker has offered a tool yet.")).toBeTruthy();
    expect(within(palette).getByText("No worker has offered a model yet.")).toBeTruthy();
  });

  test("says when what workers offer cannot load", async () => {
    const fake = fakeEditor();
    fake.workers.capabilities.$get = mock(async () => reply(500, { error: "internal" }));
    renderEditor(fake, NEW);
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    expect(await within(palette).findByText("Could not load what workers offer.")).toBeTruthy();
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

const panelOf = (id: string) => screen.findByRole("complementary", { name: `Settings of ${id}` });
const cardOf = (label: string) => screen.findByLabelText(label);

describe("the config panel", () => {
  beforeAll(mockReactFlow);

  test("a live issue shows on the node and in its field, and clears when fixed", async () => {
    renderEditor(fakeEditor(), NEW);
    const user = userEvent.setup();
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await user.click(within(palette).getByRole("button", { name: /^Branch/ }));

    const panel = await panelOf("branch-1");
    const condition = within(panel).getByLabelText("Condition");
    expect(condition.getAttribute("aria-invalid")).toBe("true");
    expect((await cardOf("Branch branch-1")).textContent).toContain("1");
    expect(
      within(await cardOf("Branch branch-1"))
        .getByRole("img")
        .getAttribute("aria-label"),
    ).toBe("1 problem");

    await user.type(condition, "true");
    await waitFor(() => expect(condition.getAttribute("aria-invalid")).toBeNull());
    expect(within(await cardOf("Branch branch-1")).queryByRole("img")?.tagName).toBeUndefined();
  });

  test("configures a fit node from the services and the models workers offer", async () => {
    renderEditor(fakeEditor(), NEW);
    const user = userEvent.setup();
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await user.click(within(palette).getByRole("button", { name: /^Fit/ }));

    const panel = await panelOf("fit-1");
    await within(panel).findByRole("option", { name: "Cloud migration" });
    await user.selectOptions(within(panel).getByLabelText("Service"), "cloud");
    await within(panel).findByRole("option", { name: "llm:ollama:qwen3:32b" });
    await user.selectOptions(within(panel).getByLabelText("Add a model"), "llm:ollama:qwen3:32b");

    expect(within(panel).getByText("llm:ollama:qwen3:32b", { selector: "span" })).toBeTruthy();
    await waitFor(() =>
      expect(
        within(screen.getByLabelText("Fit fit-1")).queryByRole("img")?.tagName,
      ).toBeUndefined(),
    );
  });

  test("a tool node takes one CEL field per input of the chosen tool", async () => {
    renderEditor(fakeEditor(), NEW);
    const user = userEvent.setup();
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await user.click(await within(palette).findByRole("button", { name: /enrich\.dns/ }));

    const panel = await panelOf("tool-1");
    expect((within(panel).getByLabelText("Tool") as HTMLSelectElement).value).toBe("enrich.dns");
    await user.type(within(panel).getByLabelText("domain"), '"example.com"');
    await waitFor(() =>
      expect(
        within(screen.getByLabelText("Tool tool-1")).queryByRole("img")?.tagName,
      ).toBeUndefined(),
    );
  });

  test("Connect to… omits a target that closes a cycle and wires an allowed one", async () => {
    renderEditor(fakeEditor({ detail: stored({ doc: CHAIN }) }), EDIT);
    const user = userEvent.setup();
    await user.click(await cardOf("Tool t2"));

    const panel = await panelOf("t2");
    const connect = within(panel).getByLabelText("Connect out to");
    expect(
      within(connect)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Connect to…", "t3"]);
    await user.selectOptions(connect, "t3.in");
    expect(within(panel).getByRole("button", { name: "Remove out to t3" })).toBeTruthy();

    await user.click(within(panel).getByRole("button", { name: "Remove out to t3" }));
    expect(
      within(panel).queryByRole("button", { name: "Remove out to t3" })?.tagName,
    ).toBeUndefined();
  });

  test("Remove node takes the node and its edges off the canvas", async () => {
    renderEditor(fakeEditor({ detail: stored({ doc: CHAIN }) }), EDIT);
    const user = userEvent.setup();
    await user.click(await cardOf("Tool t1"));
    await user.click(within(await panelOf("t1")).getByRole("button", { name: "Remove node" }));

    await waitFor(() => expect(screen.queryByLabelText("Tool t1")?.tagName).toBeUndefined());
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Pipeline canvas" }));
    expect(screen.getByText("Removed t1.")).toBeTruthy();
    await user.click(await cardOf("Tool t2"));
    const connect = within(await panelOf("t2")).getByLabelText("Connect out to");
    expect(
      within(connect)
        .getAllByRole("option")
        .map((o) => (o as HTMLOptionElement).value),
    ).toEqual(["", "t3.in"]);
  });
});

const FITTED: PipelineDoc = {
  nodes: [
    { id: "click", type: "click", config: {}, position: { x: 0, y: 0 } },
    {
      id: "fit-cloud",
      type: "fit",
      config: { service: "cloud", connectors: ["llm:ollama:qwen3:32b"], guidance: "Cloud only." },
      position: { x: 240, y: 0 },
    },
    { id: "rank", type: "rank", config: {}, position: { x: 480, y: 0 } },
  ],
  edges: [wire("click", "fit-cloud"), wire("fit-cloud", "rank")],
};

describe("a service no fit node covers", () => {
  beforeAll(mockReactFlow);

  test("Add fit node copies the first fit node's edges and models for the service", async () => {
    renderEditor(fakeEditor({ detail: stored({ doc: FITTED }) }), EDIT);
    const user = userEvent.setup();
    expect((await screen.findByText("AI assistants", { selector: "strong" })).textContent).toBe(
      "AI assistants",
    );
    expect(screen.queryByText("Retired service")?.tagName).toBeUndefined();

    await user.click(screen.getByRole("button", { name: "Add fit node for AI assistants" }));

    const panel = await panelOf("fit-ai");
    expect((within(panel).getByLabelText("Service") as HTMLSelectElement).value).toBe("ai");
    expect(within(panel).getByText("llm:ollama:qwen3:32b", { selector: "span" })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Remove out to rank" })).toBeTruthy();
    expect((within(panel).getByLabelText("Guidance") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByRole("button", { name: /^Add fit node/ })?.tagName).toBeUndefined();
  });
});

describe("a fit node named for its service", () => {
  beforeAll(mockReactFlow);

  test("takes -2 when a node already has the name", async () => {
    const doc: PipelineDoc = {
      ...FITTED,
      nodes: [
        ...FITTED.nodes,
        { id: "fit-ai", type: "tool", config: { tool: "enrich.dns", input: {} } },
      ],
    };
    renderEditor(fakeEditor({ detail: stored({ doc }) }), EDIT);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add fit node for AI assistants" }));

    expect((await panelOf("fit-ai-2")).tagName).toBe("ASIDE");
  });
});

describe("a rank node's weights", () => {
  beforeAll(mockReactFlow);

  test("show without float noise", async () => {
    const doc: PipelineDoc = {
      nodes: [
        {
          id: "rank",
          type: "rank",
          config: { weights: { fit: 0.800000011920929, rules: 0.20000000298023224 } },
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
    };
    renderEditor(fakeEditor({ detail: stored({ doc }) }), EDIT);
    const user = userEvent.setup();
    await user.click(await cardOf("Rank rank"));
    const panel = await panelOf("rank");

    expect((within(panel).getByLabelText("Fit") as HTMLInputElement).value).toBe("0.8");
    expect((within(panel).getByLabelText("Rules") as HTMLInputElement).value).toBe("0.2");
  });
});

describe("the editor's opening viewport", () => {
  beforeAll(mockReactFlow);

  test("a stored pipeline opens centred once the canvas has its size, not at the canvas's corner", async () => {
    const rect = HTMLElement.prototype.getBoundingClientRect;
    const Observer = globalThis.ResizeObserver;
    const observers: [ResizeObserverCallback, ResizeObserver][] = [];
    let width = 0;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      return this.getAttribute("aria-label") === "Pipeline canvas"
        ? ({
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: width,
            bottom: 600,
            width,
            height: 600,
          } as DOMRect)
        : rect.call(this);
    };
    globalThis.ResizeObserver = class extends Observer {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        observers.push([callback, this]);
      }
    };
    try {
      renderEditor(fakeEditor(), EDIT);
      const canvas = await screen.findByRole("region", { name: "Pipeline canvas" });
      await waitFor(() => expect(within(canvas).getByText("output")).toBeTruthy());
      await new Promise((resolve) => setTimeout(resolve, 50));
      width = 1440;
      act(() => {
        for (const [callback, observer] of observers)
          callback([{ target: canvas } as never], observer);
      });
      const viewport = () =>
        (canvas.querySelector(".react-flow__viewport") as HTMLElement | null)?.style.transform;
      await waitFor(() =>
        expect(viewport()?.replaceAll(" ", "")).not.toBe("translate(0px,0px)scale(1)"),
      );
      expect(viewport()).toMatch(/scale\(1\)$/);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = rect;
      globalThis.ResizeObserver = Observer;
    }
  });
});

describe("the palette's models", () => {
  beforeAll(mockReactFlow);

  test("a model name carries its full text as a title", async () => {
    renderEditor(fakeEditor(), NEW);
    const palette = await screen.findByRole("navigation", { name: "Palette" });

    expect(within(palette).getByTitle("llm:ollama:qwen3:32b").textContent).toBe(
      "llm:ollama:qwen3:32b",
    );
  });

  test("a model in a node's settings carries its full text as a title", async () => {
    const doc: PipelineDoc = {
      nodes: [
        ...STORED.nodes,
        {
          id: "fit-cloud",
          type: "fit",
          config: { service: "cloud", connectors: ["llm:anthropic:claude-sonnet-5-5:search"] },
          position: { x: 480, y: 0 },
        },
      ],
      edges: STORED.edges,
    };
    renderEditor(fakeEditor({ detail: stored({ doc }) }), EDIT);
    await userEvent.setup().click(await cardOf("Fit fit-cloud"));
    const panel = await panelOf("fit-cloud");

    expect(within(panel).getByTitle("llm:anthropic:claude-sonnet-5-5:search").textContent).toBe(
      "llm:anthropic:claude-sonnet-5-5:search",
    );
  });
});

const putBody = (fn: { mock: { calls: unknown[][] } }, call = 0) =>
  ((fn.mock.calls[call]?.[0] ?? {}) as { json: Record<string, unknown> }).json;
const problemsList = () => screen.findByRole("region", { name: "Problems" });

describe("saving", () => {
  beforeAll(mockReactFlow);

  test("sends the name, the graph and the version it started from, then shows the new version", async () => {
    const fake = fakeEditor();
    const router = renderEditor(fake, EDIT);
    const user = userEvent.setup();
    const name = await screen.findByLabelText("Pipeline name");
    expect(
      screen.getByText(
        "Editing version 4 · saving makes version 5 · runs in flight finish on their version",
      ),
    ).toBeTruthy();
    await user.clear(name);
    await user.type(name, "Find better fits");
    expect(
      screen.getByText(/Editing version 4 · unsaved changes · saving makes version 5/),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save version 5" }));

    await waitFor(() => expect(fake.put).toHaveBeenCalledTimes(1));
    expect(fake.put.mock.calls[0]?.[0]).toMatchObject({ param: { id: PIPELINE_ID } });
    expect(putBody(fake.put)).toEqual({ name: "Find better fits", doc: STORED, basedOn: 4 });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/pipelines/${PIPELINE_ID}`));
    expect(router.state.location.search).toEqual({ version: 5 });
  });

  test("a new pipeline is created without a basedOn", async () => {
    const fake = fakeEditor();
    const router = renderEditor(fake, NEW);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Pipeline name"), "Fresh");
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await user.click(within(palette).getByRole("button", { name: /^Click/ }));
    await user.click(screen.getByRole("button", { name: "Save version 1" }));

    await waitFor(() => expect(fake.post).toHaveBeenCalledTimes(1));
    const body = putBody(fake.post) as { name: string; doc: PipelineDoc; basedOn?: number };
    expect(body.name).toBe("Fresh");
    expect(body.doc.nodes.map((n) => n.id)).toEqual(["click-1"]);
    expect("basedOn" in body).toBe(false);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/pipelines/${PIPELINE_ID}`));
  });

  test("a new node starts with its required switches off and its free required text empty, not missing", async () => {
    const fake = fakeEditor();
    renderEditor(fake, NEW);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Pipeline name"), "Seeded");
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await user.click(within(palette).getByRole("button", { name: /^Schedule/ }));
    await user.click(within(palette).getByRole("button", { name: /^LLM/ }));
    await user.click(screen.getByRole("button", { name: /^Save version 1/ }));

    const list = await problemsList();
    expect(within(list).queryByRole("button", { name: /^cron-1\.enabled/ })).toBeNull();
    expect(within(list).queryByRole("button", { name: /^llm-1\.system/ })).toBeNull();
    expect(within(list).getByRole("button", { name: /^llm-1\.prompt/ })).toBeTruthy();
  });

  test("with live issues Save sends nothing and moves to the problems list", async () => {
    const fake = fakeEditor();
    renderEditor(fake, NEW);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Pipeline name"), "Broken");
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await user.click(within(palette).getByRole("button", { name: /^Branch/ }));
    await user.click(screen.getByRole("button", { name: "Save version 1" }));

    const list = await problemsList();
    expect(within(list).getByRole("button", { name: /^branch-1\.condition/ })).toBeTruthy();
    expect(document.activeElement).toBe(list);
    expect(fake.post).not.toHaveBeenCalled();
  });

  test("the issues of a 400 land in the problems list as refused by the server", async () => {
    const fake = fakeEditor();
    fake.put.mockImplementationOnce(async () =>
      reply(400, {
        error: "invalid_request",
        issues: [{ path: ["doc"], message: "Pipeline Refit subscribes to node output" }],
      }),
    );
    renderEditor(fake, EDIT);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Save version 5" }));

    const list = await problemsList();
    expect(within(list).getByText(/Pipeline Refit subscribes to node output/)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(list));
    expect(within(list).getByText(/refused by the server/)).toBeTruthy();
  });

  test("a refusal under a node names the node and field of the sent draft, and links to it", async () => {
    const fake = fakeEditor();
    fake.put.mockImplementationOnce(async () =>
      reply(400, {
        error: "invalid_request",
        issues: [{ path: ["doc", "nodes", 1, "config", "outputs", 0], message: "unknown output" }],
      }),
    );
    renderEditor(fake, EDIT);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Save version 5" }));

    const list = await problemsList();
    expect(list.textContent).not.toContain("doc.nodes");
    expect(within(list).getByText(/unknown output/)).toBeTruthy();
    expect(within(list).getByText(/refused by the server/)).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: "output.outputs.0" }));
    expect(await panelOf("output")).toBeTruthy();
  });

  test("a 409 offers the newer version and Save anyway resends on top of it", async () => {
    const fake = fakeEditor();
    fake.put.mockImplementationOnce(async () =>
      reply(409, {
        error: "changed_since",
        at: "2026-12-03T10:00:00.000Z",
        by: null,
        via: null,
        version: 6,
      }),
    );
    const router = renderEditor(fake, EDIT);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Save version 5" }));

    expect(await screen.findByText(/Version 6 was saved since you started/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save version 7" })).toBeTruthy();
    expect(screen.getByText(/saving makes version 7/)).toBeTruthy();
    const open = screen.getByRole("link", { name: "Open version 6" });
    expect(open.getAttribute("href")).toBe(`/pipelines/${PIPELINE_ID}?version=6`);
    await user.click(screen.getByRole("button", { name: "Save anyway" }));

    await waitFor(() => expect(fake.put).toHaveBeenCalledTimes(2));
    expect(putBody(fake.put, 1).basedOn).toBe(6);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/pipelines/${PIPELINE_ID}`));
  });
});

describe("saving after a conflict", () => {
  beforeAll(mockReactFlow);

  test("the primary Save, which names version M+1, saves on top of version M", async () => {
    const fake = fakeEditor();
    fake.put.mockImplementationOnce(async () =>
      reply(409, {
        error: "changed_since",
        at: "2026-12-03T10:00:00.000Z",
        by: null,
        via: null,
        version: 6,
      }),
    );
    renderEditor(fake, EDIT);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Save version 5" }));
    await user.click(await screen.findByRole("button", { name: "Save version 7" }));

    await waitFor(() => expect(fake.put).toHaveBeenCalledTimes(2));
    expect(putBody(fake.put, 1).basedOn).toBe(6);
  });
});

describe("leaving the editor", () => {
  beforeAll(mockReactFlow);

  test("asks first when the draft has changes, and Stay keeps the editor", async () => {
    const router = renderEditor(fakeEditor(), EDIT);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Pipeline name"), "!");
    await user.click(screen.getByRole("link", { name: "Cancel" }));

    expect(await screen.findByText("Leave without saving?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stay" }));
    await waitFor(() =>
      expect(screen.queryByText("Leave without saving?")?.textContent).toBeUndefined(),
    );
    expect(router.state.location.pathname).toBe(EDIT);

    await user.click(screen.getByRole("link", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Leave" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/pipelines/${PIPELINE_ID}`));
  });

  test("the browser asks before closing the tab only while the draft has changes", async () => {
    window.history.replaceState(null, "", EDIT);
    renderEditor(fakeEditor(), EDIT, createBrowserHistory());
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const name = await screen.findByLabelText("Pipeline name");
    expect(unload()).toBe(false);
    await userEvent.setup().type(name, "!");
    expect(unload()).toBe(true);
  });

  test("leaves at once when nothing changed", async () => {
    const router = renderEditor(fakeEditor(), EDIT);
    await userEvent.setup().click(await screen.findByRole("link", { name: "Cancel" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/pipelines/${PIPELINE_ID}`));
  });
});

const cron: PipelineDoc = {
  nodes: [
    {
      id: "cron-1",
      type: "cron",
      config: { everyMinutes: 60, enabled: true },
      position: { x: 0, y: 0 },
    },
  ],
  edges: [],
};

describe("what the editor review found", () => {
  beforeAll(mockReactFlow);

  test("a failed background refetch keeps the editor and its draft", async () => {
    const fake = fakeEditor();
    renderEditor(fake, EDIT);
    const user = userEvent.setup();
    const name = await screen.findByLabelText("Pipeline name");
    await user.type(name, " v2");
    fake.pipelines[":id"].$get.mockImplementation(async () => reply(500, {}));
    window.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(fake.pipelines[":id"].$get.mock.calls.length).toBeGreaterThan(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect((screen.getByLabelText("Pipeline name") as HTMLInputElement).value).toBe("Find fits v2");
  });

  test("invalid JSON in a fallback field is a problem: Save sends nothing", async () => {
    const doc: PipelineDoc = {
      nodes: [
        { id: "click", type: "click", config: {}, position: { x: 0, y: 0 } },
        {
          id: "readiness",
          type: "readiness",
          config: { services: "all" },
          position: { x: 240, y: 0 },
        },
      ],
      edges: [wire("click", "readiness")],
    };
    const fake = fakeEditor({ detail: stored({ doc }) });
    renderEditor(fake, EDIT);
    const user = userEvent.setup();
    await user.click(await cardOf("Readiness readiness"));
    const services = within(await panelOf("readiness")).getByLabelText("Services");
    await user.clear(services);
    await user.type(services, "{{not json");
    await user.tab();
    expect(within(await panelOf("readiness")).getByText("This is not valid JSON.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save version 5" }));

    const list = await problemsList();
    expect(within(list).getByText("readiness.services")).toBeTruthy();
    expect(document.activeElement).toBe(list);
    expect(fake.put).not.toHaveBeenCalled();
  });

  test("invalid JSON stays a problem, with its text, after another node is selected", async () => {
    const doc: PipelineDoc = {
      nodes: [
        { id: "click", type: "click", config: {}, position: { x: 0, y: 0 } },
        {
          id: "readiness",
          type: "readiness",
          config: { services: "all" },
          position: { x: 240, y: 0 },
        },
      ],
      edges: [wire("click", "readiness")],
    };
    const fake = fakeEditor({ detail: stored({ doc }) });
    renderEditor(fake, EDIT);
    const user = userEvent.setup();
    await user.click(await cardOf("Readiness readiness"));
    const services = within(await panelOf("readiness")).getByLabelText("Services");
    await user.clear(services);
    await user.type(services, "{{not json");
    await user.tab();
    await user.click(await cardOf("Click click"));
    await panelOf("click");
    await user.click(screen.getByRole("button", { name: "Save version 5" }));

    const list = await problemsList();
    expect(within(list).getByText("readiness.services")).toBeTruthy();
    expect(fake.put).not.toHaveBeenCalled();
    await user.click(await cardOf("Readiness readiness"));
    const again = within(await panelOf("readiness")).getByLabelText(
      "Services",
    ) as HTMLTextAreaElement;
    expect(again.value).toBe("{not json");
  });

  test("an empty required field reads Required", async () => {
    renderEditor(fakeEditor(), NEW);
    const user = userEvent.setup();
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    await user.click(within(palette).getByRole("button", { name: /^Branch/ }));

    expect(within(await panelOf("branch-1")).getByText("Required")).toBeTruthy();
    expect(within(await problemsList()).getByText("Required")).toBeTruthy();
  });

  test("nodes added from the palette never sit on one another", async () => {
    const fake = fakeEditor();
    renderEditor(fake, NEW);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Pipeline name"), "Three");
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    for (let i = 0; i < 3; i++)
      await user.click(within(palette).getByRole("button", { name: /^Click/ }));
    await user.click(screen.getByRole("button", { name: "Save version 1" }));

    await waitFor(() => expect(fake.post).toHaveBeenCalledTimes(1));
    const { nodes } = putBody(fake.post).doc as PipelineDoc;
    expect(nodes).toHaveLength(3);
    for (const [i, a] of nodes.entries()) {
      for (const b of nodes.slice(i + 1)) {
        const dx = Math.abs((a.position?.x ?? 0) - (b.position?.x ?? 0));
        const dy = Math.abs((a.position?.y ?? 0) - (b.position?.y ?? 0));
        expect(dx >= 210 || dy >= 100).toBe(true);
      }
    }
  });

  test("Delete in the settings panel keeps the node", async () => {
    renderEditor(fakeEditor({ detail: stored({ doc: cron }) }), EDIT);
    const user = userEvent.setup();
    await user.click(await cardOf("Schedule cron-1"));
    const toggle = within(await panelOf("cron-1")).getByRole("switch");
    toggle.focus();
    await user.keyboard("{Delete}");

    expect(await cardOf("Schedule cron-1")).toBeTruthy();
    expect(within(await panelOf("cron-1")).getByRole("switch")).toBeTruthy();
  });

  test("a second click on Save while saving sends once", async () => {
    const fake = fakeEditor();
    let release: () => void = () => {};
    fake.put.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(reply(200, stored({ version: 5 }))))),
    );
    renderEditor(fake, EDIT);
    const user = userEvent.setup();
    const save = await screen.findByRole("button", { name: "Save version 5" });
    await user.click(save);
    await user.click(save);
    release();

    await waitFor(() => expect(fake.put).toHaveBeenCalledTimes(1));
  });

  test("an output picks its pipeline and node, and a new pipeline clears the node", async () => {
    const other = "b0000000-0000-4000-8000-000000000002";
    const list = [
      {
        id: PIPELINE_ID,
        name: "Find fits",
        version: 4,
        updatedAt: "2026-12-02T10:00:00.000Z",
        runs: { active: 0, waiting: 0 },
      },
      {
        id: other,
        name: "Refit",
        version: 1,
        updatedAt: "2026-12-02T10:00:00.000Z",
        runs: { active: 0, waiting: 0 },
      },
    ];
    const subscribe: PipelineDoc = {
      nodes: [
        { id: "start", type: "subscribe", config: { outputs: [] }, position: { x: 0, y: 0 } },
        { id: "click", type: "click", config: {}, position: { x: 0, y: 4 } },
        { id: "output", type: "output", config: {}, position: { x: 4, y: 0 } },
      ],
      edges: [],
    };
    renderEditor(fakeEditor({ detail: stored({ doc: subscribe }), list }), EDIT);
    const user = userEvent.setup();
    await user.click(await cardOf("Subscribe start"));
    const panel = await panelOf("start");
    await within(panel).findByRole("option", { name: "Refit" });
    await user.selectOptions(within(panel).getByLabelText("Add an output"), PIPELINE_ID);
    await within(panel).findByRole("option", { name: "output · Output" });
    expect(within(panel).queryByRole("option", { name: /Click/ })?.tagName).toBeUndefined();
    expect(within(panel).getByText("Choose a node").tagName).toBe("P");
    const problems = screen.getByRole("region", { name: "Problems" });
    expect(within(problems).getByText("Choose a node")).toBeTruthy();
    await user.selectOptions(within(panel).getByLabelText("Node of output 1"), "output");
    expect((within(panel).getByLabelText("Node of output 1") as HTMLSelectElement).value).toBe(
      "output",
    );

    await user.selectOptions(within(panel).getByLabelText("Pipeline of output 1"), other);
    expect((within(panel).getByLabelText("Pipeline of output 1") as HTMLSelectElement).value).toBe(
      other,
    );
    expect((within(panel).getByLabelText("Node of output 1") as HTMLSelectElement).value).toBe("");
  });
});

describe("the refusal line", () => {
  beforeAll(mockReactFlow);

  /** Drags from a node's out handle over another node's in handle and lets go. */
  async function drag(from: string, over: string) {
    const out = (await cardOf(`Tool ${from}`)).querySelector(".react-flow__handle.source");
    const target = (await cardOf(`Tool ${over}`)).querySelector(".react-flow__handle.target");
    document.elementFromPoint = () => target as Element;
    document.elementsFromPoint = () => [target as Element];
    fireEvent.mouseDown(out as Element, { clientX: 5, clientY: 5 });
    fireEvent.mouseMove(document, { clientX: 6, clientY: 6 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const line = screen.getByRole("status", { name: "" });
    const said = line.textContent;
    fireEvent.mouseUp(document, { clientX: 6, clientY: 6 });
    return said;
  }

  test("says why a connection is refused, and clears when the next connection is made", async () => {
    renderEditor(fakeEditor({ detail: stored({ doc: CHAIN }) }), EDIT);
    await cardOf("Tool t2");

    expect(await drag("t2", "t1")).toBe("This edge would close a loop.");
    expect(await drag("t2", "t3")).toBe("");
    await userEvent.setup().click(await cardOf("Tool t2"));
    expect(
      within(await panelOf("t2")).getByRole("button", { name: "Remove out to t3" }),
    ).toBeTruthy();
  });
  test("clears when a refused drag ends without a connection", async () => {
    renderEditor(fakeEditor({ detail: stored({ doc: CHAIN }) }), EDIT);
    await cardOf("Tool t2");

    expect(await drag("t2", "t1")).toBe("This edge would close a loop.");
    await waitFor(() => expect(screen.getByRole("status", { name: "" }).textContent).toBe(""));
  });
});

describe("moving a card with the keyboard", () => {
  beforeAll(mockReactFlow);

  test("arrow keys move the selected, focused card and the move is saved", async () => {
    const fake = fakeEditor();
    renderEditor(fake, EDIT);
    const user = userEvent.setup();
    const card = await cardOf("Click click");
    await user.click(card);
    card.focus();
    await user.keyboard("{ArrowRight}{ArrowRight}{ArrowDown}");
    await user.click(await screen.findByRole("button", { name: "Save version 5" }));

    await waitFor(() => expect(fake.put).toHaveBeenCalledTimes(1));
    const moved = (putBody(fake.put).doc as PipelineDoc).nodes.find((n) => n.id === "click");
    expect(moved?.position).not.toEqual({ x: 0, y: 0 });
  });
});

describe("a node added below the visible canvas", () => {
  beforeAll(mockReactFlow);

  test("the view moves to bring it into sight", async () => {
    renderEditor(fakeEditor(), EDIT);
    const user = userEvent.setup();
    const palette = await screen.findByRole("navigation", { name: "Palette" });
    const viewport = () =>
      (document.querySelector(".react-flow__viewport") as HTMLElement).style.transform;
    await user.click(within(palette).getByRole("button", { name: /^Click/ }));
    const first = viewport();
    await user.click(within(palette).getByRole("button", { name: /^Click/ }));
    await user.click(within(palette).getByRole("button", { name: /^Click/ }));

    expect(viewport()).not.toBe(first);
  });
});
