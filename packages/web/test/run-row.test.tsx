import { describe, expect, mock, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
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
import { LiveContext } from "../src/live/subscriptions";
import { RunRow } from "../src/pipelines/run-row";
import { ListWell } from "../src/ui/section";
import { renderWithClient, reply } from "./helpers";
import { liveHub } from "./live-helpers";
import { COMPANY_ID, detailNode, OTHER_COMPANY_ID, RUN_ID, run, runDetail } from "./run-fixtures";

function fakeRuns(details: unknown[]) {
  let call = 0;
  const stop = mock(async (_request?: unknown) => reply(204));
  const read = mock(async (_request?: unknown) =>
    reply(200, details[Math.min(call++, details.length - 1)]),
  );
  return { runs: { ":id": { $get: read, stop: { $post: stop } } }, read, stop };
}

function renderRow(fake: object, over = run(), hub = liveHub()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    hub,
    ...renderWithClient(
      <LiveContext.Provider value={hub.value}>
        <ListWell label="Runs">
          <RunRow run={over} show="pipeline" />
        </ListWell>
      </LiveContext.Provider>,
      fake,
      queryClient,
    ),
  };
}

describe("the run row", () => {
  test("collapsed, it shows the pipeline, its state and why a run waits", async () => {
    const fake = fakeRuns([runDetail()]);
    renderRow(
      fake,
      run({
        state: "waiting",
        nodes: [detailNode({ state: "queued", waitReason: "no worker offers web.fetch" })],
      }),
    );

    expect(screen.getByText("Find fits v3")).toBeTruthy();
    expect(screen.getByText("waiting")).toBeTruthy();
    expect(screen.getByText("no worker offers web.fetch")).toBeTruthy();
    expect(fake.read).not.toHaveBeenCalled();
  });

  test("the wait reason comes from the first node in flow order that has one", () => {
    renderRow(
      fakeRuns([]),
      run({
        state: "waiting",
        nodes: [
          detailNode({ nodeId: "a", state: "done" }),
          detailNode({ nodeId: "b", state: "queued", waitReason: "no worker offers b" }),
          detailNode({ nodeId: "c", state: "queued", waitReason: "no worker offers c" }),
        ],
      }),
    );
    expect(screen.getByText("no worker offers b")).toBeTruthy();
    expect(screen.queryByText("no worker offers c")?.textContent).toBeUndefined();
  });

  test("a subscribed run names the pipeline that started it", () => {
    renderRow(
      fakeRuns([]),
      run({
        trigger: "subscribe",
        startedBy: { pipelineId: "9b2e1d63-4c9f-4e7b-8d22-6f3e5a7b9c03", name: "Enrich and facts" },
      }),
    );
    expect(screen.getByText("started by Enrich and facts")).toBeTruthy();
  });

  test("a stopped run shows its stop reason", () => {
    renderRow(fakeRuns([]), run({ state: "stopped", reason: "stopped by a person" }));
    expect(screen.getByText("stopped by a person")).toBeTruthy();
  });

  test("expanding requests the run once and shows a node's evidence, its source and the other company", async () => {
    const fake = fakeRuns([
      runDetail({
        nodes: [
          detailNode({
            evidenceCount: 51,
            attempts: 2,
            connector: "ollama-local",
            usage: { inputTokens: 1200, outputTokens: 300 },
            evidence: [
              {
                id: "e1000000-0000-4000-8000-000000000001",
                entity: { type: "company", id: OTHER_COMPANY_ID, name: "Globex" },
                kind: "headcount",
                value: { employees: 40 },
                source: { url: "https://globex.example/about", quote: "about forty people" },
                seenAt: "2026-12-02T10:00:03.000Z",
              },
              {
                id: "e1000000-0000-4000-8000-000000000002",
                entity: { type: "company", id: COMPANY_ID, name: "Acme Robotics" },
                kind: "site",
                value: "acme.example",
                source: { url: "javascript:alert(1)" },
                seenAt: "2026-12-02T10:00:03.000Z",
              },
            ],
          }),
        ],
      }),
    ]);
    renderRow(fake);

    await userEvent.setup().click(screen.getByRole("button", { name: "Details Find fits v3" }));

    expect(await screen.findByText("headcount")).toBeTruthy();
    expect(screen.getByText('{"employees":40}')).toBeTruthy();
    expect(screen.getByText("Globex")).toBeTruthy();
    expect(screen.getByText("about forty people")).toBeTruthy();
    const link = screen.getByRole("link", { name: /globex\.example/ });
    expect(link.getAttribute("href")).toBe("https://globex.example/about");
    expect(screen.queryByRole("link", { name: /javascript/ })?.textContent).toBeUndefined();
    expect(screen.getByText("javascript:alert(1)")).toBeTruthy();
    expect(screen.getByText("showing 2 of 51")).toBeTruthy();
    expect(screen.getByText(/ollama-local/)).toBeTruthy();
    expect(screen.getByText(/1200 in/)).toBeTruthy();
    expect(fake.read).toHaveBeenCalledTimes(1);
  });

  test("a failed node shows its error", async () => {
    const fake = fakeRuns([
      runDetail({
        state: "done",
        nodes: [detailNode({ state: "failed", error: "model timed out", ports: [] })],
      }),
    ]);
    renderRow(fake, run({ state: "done" }));

    await userEvent.setup().click(screen.getByRole("button", { name: "Details Find fits v3" }));

    expect(await screen.findByText("model timed out")).toBeTruthy();
    expect(screen.getByText("failed")).toBeTruthy();
  });

  test("a source node shows what it admitted", async () => {
    const fake = fakeRuns([
      runDetail({
        nodes: [detailNode({ admitted: { created: 3, blocklisted: 1, known: 2 } })],
      }),
    ]);
    renderRow(fake);

    await userEvent.setup().click(screen.getByRole("button", { name: "Details Find fits v3" }));

    expect(await screen.findByText(/3 new · 1 blocklisted · 2 known/)).toBeTruthy();
  });

  test("a willy.pipelines message refetches an open run", async () => {
    const fake = fakeRuns([
      runDetail({ nodes: [detailNode({ state: "queued", ports: [] })] }),
      runDetail({ nodes: [detailNode({ state: "failed", error: "gave up", ports: [] })] }),
    ]);
    const { hub } = renderRow(fake);
    await userEvent.setup().click(screen.getByRole("button", { name: "Details Find fits v3" }));
    await screen.findByText("queued");

    await hub.deliver(LIVE.pipelines, { asOf: "2026-12-02T10:00:00.000Z", data: null });

    expect(await screen.findByText("gave up")).toBeTruthy();
    expect(fake.read).toHaveBeenCalledTimes(2);
  });
});

describe("stopping a run", () => {
  test("Stop asks to confirm, posts once and the row refetches", async () => {
    const fake = fakeRuns([
      runDetail(),
      runDetail({ state: "stopped", reason: "stopped by a person" }),
    ]);
    renderRow(fake);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Details Find fits v3" }));
    await screen.findByText("fetch");

    await user.click(screen.getByRole("button", { name: "Stop Find fits v3" }));
    expect(fake.stop).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Stop run" }));

    await waitFor(() => expect(fake.stop).toHaveBeenCalledTimes(1));
    expect(fake.stop.mock.calls[0]?.[0]).toEqual({ param: { id: RUN_ID } });
    await waitFor(() => expect(fake.read).toHaveBeenCalledTimes(2));
  });

  test("Stop on a run that already finished says so", async () => {
    const fake = fakeRuns([runDetail()]);
    fake.stop.mockImplementation(async () => reply(409, { error: "not_running" }));
    renderRow(fake);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Stop Find fits v3" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop run" }),
    );

    expect((await screen.findByRole("status")).textContent).toBe("This run already finished.");
  });

  test("Stop failing says it could not stop the run", async () => {
    const fake = fakeRuns([runDetail()]);
    fake.stop.mockImplementation(async () => reply(500, {}));
    renderRow(fake);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Stop Find fits v3" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop run" }),
    );

    expect((await screen.findByRole("status")).textContent).toBe("Could not stop the run.");
  });

  test("cancelling the confirmation posts nothing", async () => {
    const fake = fakeRuns([runDetail()]);
    renderRow(fake);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Stop Find fits v3" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }),
    );

    expect(fake.stop).not.toHaveBeenCalled();
  });

  test("a finished run has no Stop button", () => {
    renderRow(fakeRuns([]), run({ state: "done" }));
    expect(screen.queryByRole("button", { name: /^Stop/ })?.textContent).toBeUndefined();
  });
});

describe("a run held for a person", () => {
  const QUESTION = "Send the intro to Acme Robotics?";
  const held = () =>
    run({
      state: "waiting",
      nodes: [
        detailNode({ nodeId: "fetch", state: "done" }),
        detailNode({
          nodeId: "gate",
          state: "held",
          ports: [],
          finishedAt: null,
          waitReason: "waiting for a person",
          question: QUESTION,
        }),
      ],
    });

  function renderInRouter(fake: object, over: ReturnType<typeof run>) {
    const root = createRootRoute();
    const runs = createRoute({
      getParentRoute: () => root,
      path: "/",
      component: () => (
        <ListWell label="Runs">
          <RunRow run={over} show="pipeline" />
        </ListWell>
      ),
    });
    const approvals = createRoute({
      getParentRoute: () => root,
      path: "/approvals",
      component: () => <p>approvals page</p>,
    });
    const router = createRouter({
      routeTree: root.addChildren([runs, approvals]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const hub = liveHub();
    renderWithClient(
      <LiveContext.Provider value={hub.value}>
        <RouterProvider router={router} />
      </LiveContext.Provider>,
      fake,
    );
    return router;
  }

  test("shows the question and links to Approvals", async () => {
    const router = renderInRouter(fakeRuns([]), held());

    expect(await screen.findByText(QUESTION)).toBeTruthy();
    expect(screen.getByText("waiting for a person")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Decide Find fits v3 in Approvals" });
    expect(link.getAttribute("href")).toBe(`/approvals?run=${held().id}&node=gate`);
    await userEvent.setup().click(link);
    await waitFor(() => expect(router.state.location.pathname).toBe("/approvals"));
  });

  test("expanded, a decided approval shows the decision, who made it, where and its note", async () => {
    const decided = run({
      state: "running",
      nodes: [detailNode({ nodeId: "gate", ports: ["rejected"] })],
    });
    const detail = runDetail({
      nodes: [
        detailNode({
          nodeId: "gate",
          ports: ["rejected"],
          decision: {
            decision: "reject",
            note: "not this quarter",
            by: "Linda Loman",
            at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
            via: "mcp",
          },
        }),
      ],
    });
    renderInRouter(fakeRuns([detail]), decided);

    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Details Find fits v3" }));

    const nodes = await screen.findByRole("list", { name: "Nodes" });
    expect(within(nodes).getByText("rejected by Linda Loman over MCP 2h ago")).toBeTruthy();
    expect(within(nodes).getByText("not this quarter")).toBeTruthy();
  });

  test("expanded, the held node reads waiting with its question", async () => {
    const detail = runDetail({ state: "waiting", nodes: held().nodes.map((n) => detailNode(n)) });
    renderInRouter(fakeRuns([detail]), held());

    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Details Find fits v3" }));

    const nodes = await screen.findByRole("list", { name: "Nodes" });
    const gate = within(nodes).getAllByRole("listitem").at(-1) as HTMLElement;
    expect(within(gate).getByText("waiting")).toBeTruthy();
    expect(within(gate).getByText(QUESTION)).toBeTruthy();
  });
});
