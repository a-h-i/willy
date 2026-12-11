import { beforeAll, describe, expect, mock, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import type { PipelineCounts, PipelineDetail } from "@willy/shared/engine";
import { LiveContext } from "../src/live/subscriptions";
import { parsePipelineSearch } from "../src/pipelines/search";
import { PipelineScreen, PipelinesScreen } from "../src/routes/pipelines";
import { renderWithClient, reply } from "./helpers";
import { liveHub } from "./live-helpers";
import { mockReactFlow } from "./react-flow";
import { COMPANY_ID, PIPELINE_ID, run } from "./run-fixtures";

const zeros = { pending: 0, queued: 0, waiting: 0, running: 0, done: 0, skipped: 0, failed: 0 };

const counts = (over: Partial<PipelineCounts> = {}): PipelineCounts => ({
  version: 3,
  active: [],
  nodes: [
    { nodeId: "click", type: "click", counts: { ...zeros, done: 4 }, waitReasons: [] },
    {
      nodeId: "fetch",
      type: "web.fetch",
      counts: { ...zeros, done: 2, waiting: 1, running: 3, failed: 1 },
      waitReasons: ["no worker offers web.fetch"],
    },
    { nodeId: "output", type: "output", counts: zeros, waitReasons: [] },
  ],
  ...over,
});

const clickToSource = {
  nodes: [
    { id: "click", type: "click", config: {} },
    { id: "source", type: "source", config: {} },
  ],
  edges: [{ from: { node: "click", port: "out" }, to: { node: "source", port: "in" } }],
};

/** The graph the counts above are of: click feeds fetch, which feeds output; no positions. */
const threeNodes: PipelineDetail["doc"] = {
  nodes: [
    { id: "click", type: "click", config: {} },
    { id: "fetch", type: "tool", config: { tool: "web.fetch", input: {} } },
    { id: "output", type: "output", config: {} },
  ],
  edges: [
    { from: { node: "click", port: "out" }, to: { node: "fetch", port: "in" } },
    { from: { node: "fetch", port: "out" }, to: { node: "output", port: "in" } },
  ],
};

const detail = (doc: PipelineDetail["doc"] = threeNodes): PipelineDetail => ({
  id: PIPELINE_ID,
  name: "Find fits",
  version: 3,
  updatedAt: "2026-12-02T10:00:00.000Z",
  doc,
  versions: [{ version: 3, createdAt: "2026-12-02T10:00:00.000Z" }],
});

const page = (ids: string[], nextCursor: string | null = null) => ({
  items: ids.map((id) => run({ id })),
  nextCursor,
});

const lead = (name: string) => ({ companyId: COMPANY_ID, name, domain: "acme.example" });

const RUN_A = "a0000000-0000-4000-8000-000000000001";
const RUN_B = "a0000000-0000-4000-8000-000000000002";

function fakePipelines(
  over: {
    list?: unknown;
    counts?: PipelineCounts;
    runPages?: unknown[];
    doc?: PipelineDetail["doc"];
    leads?: unknown[];
    versionDoc?: PipelineDetail["doc"];
    start?: () => Promise<ReturnType<typeof reply>>;
  } = {},
) {
  const pages = over.runPages ?? [page([RUN_A])];
  const countsGet = mock(async (_request?: unknown) => reply(200, over.counts ?? counts()));
  const runsGet = mock(async (request?: unknown) => {
    const cursor = (request as { query?: { cursor?: string } } | undefined)?.query?.cursor;
    return reply(200, pages[cursor ? 1 : 0]);
  });
  const versionGet = mock(async (request?: unknown) =>
    reply(200, {
      version: Number((request as { param: { version: string } }).param.version),
      createdAt: "2026-12-01T10:00:00.000Z",
      doc: over.versionDoc ?? threeNodes,
    }),
  );
  const start = mock(async (_request?: unknown) =>
    (over.start ?? (async () => reply(201, { runId: RUN_A })))(),
  );
  const found = mock(async (_request?: unknown) =>
    reply(200, { items: over.leads ?? [], nextCursor: null }),
  );
  const none = mock(async (_request?: unknown) => reply(200, { items: [], nextCursor: null }));
  return {
    countsGet,
    runsGet,
    leads: {
      ready: { $get: found },
      contacted: { $get: none },
      "in-talks": { $get: none },
      older: { $get: none },
    },
    versionGet,
    start,
    pipelines: {
      $get: mock(async () => reply(200, over.list ?? [])),
      ":id": {
        $get: mock(async () => reply(200, detail(over.doc))),
        counts: { $get: countsGet },
        versions: { ":version": { $get: versionGet } },
        runs: { $get: runsGet, $post: start },
      },
    },
    runs: {
      ":id": {
        $get: mock(async () => reply(200, {})),
        stop: { $post: mock(async () => reply(204)) },
      },
    },
  };
}

function renderAt(fake: object, path: string, hub = liveHub()) {
  const root = createRootRoute();
  const list = createRoute({
    getParentRoute: () => root,
    path: "/pipelines",
    component: PipelinesScreen,
  });
  const one = createRoute({
    getParentRoute: () => root,
    path: "/pipelines/$id",
    validateSearch: parsePipelineSearch,
    component: PipelineScreen,
  });
  const lead = createRoute({
    getParentRoute: () => root,
    path: "/leads/$id",
    component: () => <p>lead page</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([list, one, lead]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithClient(
    <LiveContext.Provider value={hub.value}>
      <RouterProvider router={router} />
    </LiveContext.Provider>,
    fake,
  );
  return { router, hub };
}

const at = (search = "") => `/pipelines/${PIPELINE_ID}${search}`;

/** Opens the Table tab and returns the counts table. */
async function showTable() {
  await userEvent.setup().click(await screen.findByRole("tab", { name: "Table" }));
  return screen.findByRole("table", { name: "Runs per node" });
}
const lastQuery = (fn: { mock: { calls: unknown[][] } }) =>
  ((fn.mock.calls.at(-1)?.[0] ?? {}) as { query?: Record<string, string> }).query;

describe("the pipelines list", () => {
  test("shows each pipeline with its version, when it was saved and its in-flight and waiting runs", async () => {
    const fake = fakePipelines({
      list: [
        {
          id: PIPELINE_ID,
          name: "Find fits",
          version: 3,
          updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
          runs: { active: 4, waiting: 1 },
        },
      ],
    });
    renderAt(fake, "/pipelines");

    const link = await screen.findByRole("link", { name: "Find fits" });
    expect(link.getAttribute("href")).toBe(at());
    expect(screen.getByText("version 3")).toBeTruthy();
    expect(screen.getByText("saved 2h ago")).toBeTruthy();
    expect(screen.getByText("4 in flight")).toBeTruthy();
    expect(screen.getByText("1 waiting")).toBeTruthy();
  });

  test("says so when there are no pipelines", async () => {
    renderAt(fakePipelines(), "/pipelines");
    expect(await screen.findByText("No pipelines yet.")).toBeTruthy();
  });
});

describe("a pipeline's canvas", () => {
  beforeAll(mockReactFlow);

  test("draws each node with its label and id, and its nonzero counts link to the runs behind them", async () => {
    const fake = fakePipelines();
    renderAt(fake, at());

    const canvas = await screen.findByRole("region", { name: "Canvas of version 3" });
    await waitFor(() => expect(within(canvas).getByText("fetch")).toBeTruthy());
    expect(within(canvas).getByText("Tool")).toBeTruthy();
    expect(within(canvas).getByText("Output")).toBeTruthy();
    expect(within(canvas).queryByRole("link", { name: /at output/ })?.textContent).toBeUndefined();
    expect(within(canvas).getByRole("link", { name: "1 waiting at fetch" }).textContent).toBe(
      "1 waiting",
    );

    await userEvent.setup().click(within(canvas).getByRole("link", { name: "1 failed at fetch" }));
    await waitFor(() =>
      expect(lastQuery(fake.runsGet)).toEqual({ version: "3", node: "fetch", nodeState: "failed" }),
    );
    expect(fake.versionGet).not.toHaveBeenCalled();
  });

  test("an older version draws its own graph, read from the version route", async () => {
    const old = {
      nodes: [{ id: "old_fetch", type: "tool", config: {}, position: { x: 0, y: 0 } }],
      edges: [],
    };
    const fake = fakePipelines({ counts: counts({ version: 2 }), versionDoc: old });
    renderAt(fake, at("?version=2"));

    const canvas = await screen.findByRole("region", { name: "Canvas of version 2" });
    await waitFor(() => expect(within(canvas).getByText("old_fetch")).toBeTruthy());
    expect(within(canvas).queryByText("output")?.textContent).toBeUndefined();
    expect(fake.versionGet.mock.calls[0]?.[0]).toMatchObject({
      param: { id: PIPELINE_ID, version: "2" },
    });
  });
});

describe("a pipeline's page", () => {
  test("shows the counts table as the route returns it, with why a node waits", async () => {
    renderAt(fakePipelines(), at());

    expect(await screen.findByRole("heading", { level: 1, name: "Find fits" })).toBeTruthy();
    expect(screen.getByText("Version 3")).toBeTruthy();
    const table = await showTable();
    const heads = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(heads).toEqual([
      "Node",
      "Type",
      "pending",
      "queued",
      "waiting",
      "running",
      "done",
      "skipped",
      "failed",
    ]);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("rowheader")[0]?.textContent)).toEqual([
      "click",
      "fetch",
      "output",
    ]);
    expect(within(rows[1] as HTMLElement).getByText("web.fetch")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("no worker offers web.fetch")).toBeTruthy();
    expect(within(rows[2] as HTMLElement).queryByRole("link")?.textContent).toBeUndefined();
  });

  test("a click on a done count and on a waiting count each list the runs of that node and state", async () => {
    const fake = fakePipelines();
    renderAt(fake, at());
    const user = userEvent.setup();

    await user.click(await screen.findByRole("link", { name: "2 done at fetch" }));
    await waitFor(() =>
      expect(lastQuery(fake.runsGet)).toMatchObject({ node: "fetch", nodeState: "done" }),
    );

    await user.click(screen.getByRole("link", { name: "1 waiting at fetch" }));
    await waitFor(() =>
      expect(lastQuery(fake.runsGet)).toEqual({
        version: "3",
        node: "fetch",
        nodeState: "waiting",
      }),
    );
    expect(screen.getByText("Runs with fetch waiting")).toBeTruthy();
  });

  test("a click on a running count lists the runs a worker is on at that node", async () => {
    const fake = fakePipelines();
    renderAt(fake, at());

    await userEvent.setup().click(await screen.findByRole("link", { name: "3 running at fetch" }));

    await waitFor(() =>
      expect(lastQuery(fake.runsGet)).toEqual({
        version: "3",
        node: "fetch",
        nodeState: "running",
      }),
    );
  });

  test("names the other versions with runs in flight and switches to one", async () => {
    const fake = fakePipelines({
      counts: counts({
        active: [
          { version: 3, runs: 2 },
          { version: 2, runs: 4 },
          { version: 1, runs: 1 },
        ],
      }),
    });
    renderAt(fake, at("?node=fetch&nodeState=done"));

    const older = await screen.findByRole("link", { name: "1 run in flight on version 1" });
    expect(screen.getByRole("link", { name: "4 runs in flight on version 2" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /on version 3/ })?.textContent).toBeUndefined();
    await userEvent.setup().click(older);

    await waitFor(() => expect(lastQuery(fake.countsGet)).toEqual({ version: "1" }));
    await waitFor(() => expect(lastQuery(fake.runsGet)).toEqual({ version: "1" }));
  });

  test("an older version's page links back to the latest", async () => {
    const fake = fakePipelines({ counts: counts({ version: 1 }) });
    renderAt(fake, at("?version=1"));

    await userEvent.setup().click(await screen.findByRole("link", { name: "Latest version (3)" }));

    await waitFor(() => expect(lastQuery(fake.countsGet)).toEqual({}));
  });

  test("the latest version's page has no link to itself", async () => {
    renderAt(fakePipelines(), at());

    await showTable();
    expect(screen.queryByRole("link", { name: /Latest version/ })?.textContent).toBeUndefined();
  });

  test("Clear filter lists every run again", async () => {
    const fake = fakePipelines();
    renderAt(fake, at("?node=fetch&nodeState=done"));
    await screen.findByText("Runs with fetch done");

    await userEvent.setup().click(screen.getByRole("link", { name: "Clear filter" }));

    await waitFor(() => expect(lastQuery(fake.runsGet)).toEqual({ version: "3" }));
  });

  test("Load more requests the next cursor", async () => {
    const fake = fakePipelines({ runPages: [page([RUN_A], "cur-1"), page([RUN_B])] });
    renderAt(fake, at());
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Load more" }));

    await waitFor(() => expect(lastQuery(fake.runsGet)).toEqual({ version: "3", cursor: "cur-1" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Load more" })?.textContent).toBeUndefined(),
    );
  });

  test("?version= in the address requests that version's counts and runs", async () => {
    const fake = fakePipelines();
    renderAt(fake, at("?version=2"));

    await showTable();
    expect(lastQuery(fake.countsGet)).toEqual({ version: "2" });
    expect(lastQuery(fake.runsGet)).toEqual({ version: "2" });
  });

  test("with no version in the address, the runs are those of the version shown", async () => {
    const fake = fakePipelines();
    renderAt(fake, at());

    await showTable();
    await waitFor(() => expect(lastQuery(fake.runsGet)).toEqual({ version: "3" }));
  });

  test("a bad address parameter never reaches the API", async () => {
    const fake = fakePipelines();
    renderAt(fake, at("?version=abc&node=fetch&nodeState=bogus"));

    await showTable();
    expect(lastQuery(fake.countsGet)).toEqual({});
    await waitFor(() => expect(lastQuery(fake.runsGet)).toEqual({ version: "3" }));
  });

  test("a state without a node is dropped", async () => {
    const fake = fakePipelines();
    renderAt(fake, at("?nodeState=done"));

    await showTable();
    await waitFor(() => expect(lastQuery(fake.runsGet)).toEqual({ version: "3" }));
  });

  test("a node without a valid state is dropped", async () => {
    const fake = fakePipelines();
    renderAt(fake, at("?node=fetch"));

    await showTable();
    await waitFor(() => expect(lastQuery(fake.runsGet)).toEqual({ version: "3" }));
  });

  test("an all-digit node id in the address is read as the node", async () => {
    const fake = fakePipelines();
    renderAt(fake, at("?node=123&nodeState=done"));

    await screen.findByText("Runs with 123 done");
    expect(lastQuery(fake.runsGet)).toEqual({ version: "3", node: "123", nodeState: "done" });
  });

  test("rows from Load more survive a willy.pipelines refetch", async () => {
    const fake = fakePipelines({
      runPages: [
        {
          items: [
            run({ id: RUN_A, entity: { type: "company", id: COMPANY_ID, name: "First Co" } }),
          ],
          nextCursor: "cur-1",
        },
        {
          items: [
            run({ id: RUN_B, entity: { type: "company", id: COMPANY_ID, name: "Second Co" } }),
          ],
          nextCursor: null,
        },
      ],
    });
    const { hub } = renderAt(fake, at());
    await userEvent.setup().click(await screen.findByRole("button", { name: "Load more" }));
    await screen.findByText("Second Co");
    const before = fake.runsGet.mock.calls.length;

    await hub.deliver(LIVE.pipelines, { asOf: "2026-12-02T10:00:00.000Z", data: null });

    await waitFor(() => expect(fake.runsGet.mock.calls.length).toBeGreaterThan(before));
    expect(screen.getByText("First Co")).toBeTruthy();
    expect(screen.getByText("Second Co")).toBeTruthy();
  });

  test("a run shows its company linking to its lead, or no company for a source run", async () => {
    const fake = fakePipelines({
      runPages: [
        { items: [run({ id: RUN_A }), run({ id: RUN_B, entity: null })], nextCursor: null },
      ],
    });
    renderAt(fake, at());

    const link = await screen.findByRole("link", { name: "Acme Robotics" });
    expect(link.getAttribute("href")).toBe(`/leads/${COMPANY_ID}`);
    expect(screen.getByText("no company")).toBeTruthy();
  });

  test("a willy.pipelines message refetches the counts", async () => {
    const fake = fakePipelines();
    const { hub } = renderAt(fake, at());
    await showTable();

    await hub.deliver(LIVE.pipelines, { asOf: "2026-12-02T10:00:00.000Z", data: null });

    await waitFor(() => expect(fake.countsGet).toHaveBeenCalledTimes(2));
  });
});

describe("Run now", () => {
  test("is shown for a pipeline whose click trigger feeds a source and starts a run with no company", async () => {
    const fake = fakePipelines({ doc: clickToSource });
    renderAt(fake, at());

    await userEvent.setup().click(await screen.findByRole("button", { name: "Run now" }));

    await waitFor(() => expect(fake.start).toHaveBeenCalledTimes(1));
    expect(fake.start.mock.calls[0]?.[0]).toEqual({ param: { id: PIPELINE_ID }, json: {} });
  });

  test("starts with no company when the click feeds an intake node", async () => {
    const fake = fakePipelines({
      doc: {
        nodes: [
          { id: "click", type: "click", config: {} },
          { id: "intake", type: "intake", config: {} },
        ],
        edges: [{ from: { node: "click", port: "out" }, to: { node: "intake", port: "in" } }],
      },
    });
    renderAt(fake, at());

    await userEvent.setup().click(await screen.findByRole("button", { name: "Run now" }));

    await waitFor(() => expect(fake.start).toHaveBeenCalledTimes(1));
    expect(fake.start.mock.calls[0]?.[0]).toEqual({ param: { id: PIPELINE_ID }, json: {} });
  });

  test("asks for a company when the click feeds another node and starts the run on it", async () => {
    const fake = fakePipelines({ doc: threeNodes, leads: [lead("Acme Robotics")] });
    renderAt(fake, at());
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Run now" }));
    expect(fake.start).not.toHaveBeenCalled();
    await user.type(await screen.findByRole("searchbox"), "acme");
    await user.click(await screen.findByRole("button", { name: /Acme Robotics/ }));

    await waitFor(() => expect(fake.start).toHaveBeenCalledTimes(1));
    expect(fake.start.mock.calls[0]?.[0]).toEqual({
      param: { id: PIPELINE_ID },
      json: { entity: { type: "company", id: COMPANY_ID } },
    });
    expect(await screen.findByText("Started")).toBeTruthy();
  });

  test("gives focus back to Run now once a run started on a picked company is sent", async () => {
    let finish: (value: ReturnType<typeof reply>) => void = () => {};
    const fake = fakePipelines({
      doc: threeNodes,
      leads: [lead("Acme Robotics")],
      start: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    renderAt(fake, at());
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Run now" }));
    await user.type(await screen.findByRole("searchbox"), "acme");
    await user.click(await screen.findByRole("button", { name: /Acme Robotics/ }));
    await waitFor(() => expect(fake.start).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    finish(reply(201, { runId: "r" }));

    expect(await screen.findByText("Started")).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Run now"));
  });

  test("has no Run now when the click feeds the manual node", async () => {
    renderAt(
      fakePipelines({
        doc: {
          nodes: [
            { id: "click", type: "click", config: {} },
            { id: "manual", type: "manual", config: {} },
          ],
          edges: [{ from: { node: "click", port: "out" }, to: { node: "manual", port: "in" } }],
        },
      }),
      at(),
    );
    await showTable();
    expect(screen.queryByRole("button", { name: "Run now" })?.textContent).toBeUndefined();
  });

  test("is not shown for a pipeline without a click trigger feeding a source", async () => {
    renderAt(
      fakePipelines({
        doc: { nodes: [{ id: "fetch", type: "web.fetch", config: {} }], edges: [] },
      }),
      at(),
    );
    await showTable();
    expect(screen.queryByRole("button", { name: "Run now" })?.textContent).toBeUndefined();
  });

  test("says already running when the pipeline has an active run", async () => {
    const fake = fakePipelines({
      doc: clickToSource,
      start: async () => reply(409, { error: "active_run" }),
    });
    renderAt(fake, at());

    await userEvent.setup().click(await screen.findByRole("button", { name: "Run now" }));

    expect(await screen.findByText("Already running")).toBeTruthy();
  });

  test("says the pipeline no longer starts by click when the API says so", async () => {
    const fake = fakePipelines({
      doc: clickToSource,
      start: async () => reply(409, { error: "no_click_trigger" }),
    });
    renderAt(fake, at());

    await userEvent.setup().click(await screen.findByRole("button", { name: "Run now" }));

    expect(await screen.findByText("This pipeline no longer starts by click.")).toBeTruthy();
  });

  test("says it could not start the run on any other failure", async () => {
    const fake = fakePipelines({ doc: clickToSource, start: async () => reply(500, {}) });
    renderAt(fake, at());

    await userEvent.setup().click(await screen.findByRole("button", { name: "Run now" }));

    expect((await screen.findByRole("status")).textContent).toBe("Could not start the run.");
  });

  test("is disabled while the run is being started", async () => {
    let finish: (value: ReturnType<typeof reply>) => void = () => {};
    const fake = fakePipelines({
      doc: clickToSource,
      start: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    renderAt(fake, at());
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Run now" }));

    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    await user.click(screen.getByRole("button", { name: "Run now" }));
    expect(fake.start).toHaveBeenCalledTimes(1);
    finish(reply(201, { runId: RUN_A }));
  });
});
