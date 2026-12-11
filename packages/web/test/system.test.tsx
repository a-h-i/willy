import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import { LiveContext } from "../src/live/subscriptions";
import { Issues } from "../src/system/issues";
import { Queue } from "../src/system/queue";
import { renderWithClient, reply } from "./helpers";
import { liveHub } from "./live-helpers";

const issue = (n: number, over: object = {}) => ({
  id: `6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a${String(n).padStart(2, "0")}`,
  level: "error",
  source: "job",
  kind: "fit",
  title: `fit: Ollama request timed out ${n}`,
  lastMessage: "",
  detail: {},
  count: 23,
  firstSeenAt: "2026-11-28T09:00:00.000Z",
  lastSeenAt: new Date(Date.now() - 12 * 60_000).toISOString(),
  resolvedAt: null,
  ...over,
});

const group = (over: object = {}) => ({
  type: "step",
  requires: ["tool:fetch"],
  requiresAny: [],
  waiting: 3,
  running: 1,
  offered: true,
  ...over,
});

const queueClient = (groups: object[]) => ({
  queue: { $get: mock(async () => reply(200, { groups })) },
});

describe("queue", () => {
  test("a group reads its capability, waiting and running; an any-of set and a job type name themselves", async () => {
    renderWithClient(
      <Queue />,
      queueClient([
        group(),
        group({ requires: [], requiresAny: ["llm:x:m", "llm:y:m"], waiting: 2, running: 0 }),
        group({ type: "ping", requires: ["job:ping"], waiting: 0, running: 4 }),
      ]),
    );

    const table = await screen.findByRole("table", { name: "Queue" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((row) => row.textContent)).toEqual([
      "tool:fetch31",
      "any of llm:x:m, llm:y:m20",
      "job:ping04",
    ]);
  });

  test("an empty queue says nothing is queued", async () => {
    renderWithClient(<Queue />, queueClient([]));

    expect(await screen.findByText("Nothing queued")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  test("a group no worker offers says so", async () => {
    renderWithClient(
      <Queue />,
      queueClient([group({ requires: ["cred:github"], offered: false }), group()]),
    );

    expect(await screen.findAllByText("no worker offers it")).toHaveLength(1);
    const row = screen.getByRole("row", { name: /cred:github/ });
    expect(within(row).getByText("no worker offers it")).toBeTruthy();
  });

  test("a failed read says so", async () => {
    renderWithClient(<Queue />, { queue: { $get: mock(async () => reply(500, {})) } });

    expect(await screen.findByText("Could not load the queue.")).toBeTruthy();
  });

  test("a willy.queue message replaces the rows without a request", async () => {
    const hub = liveHub();
    const read = mock(async () => reply(200, { groups: [group()] }));
    renderWithClient(
      <LiveContext.Provider value={hub.value}>
        <Queue />
      </LiveContext.Provider>,
      { queue: { $get: read } },
    );

    await screen.findByText("tool:fetch");
    await hub.deliver(LIVE.queue, {
      asOf: new Date(Date.now() + 1000).toISOString(),
      data: { groups: [group({ requires: ["cred:github"], waiting: 7, offered: false })] },
    });

    await waitFor(() => expect(screen.queryByText("tool:fetch")?.textContent).toBeUndefined());
    expect(screen.getByText("cred:github")).toBeTruthy();
    expect(screen.getByText("no worker offers it")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("issues", () => {
  test("issues list level, title, kind, count and times; Resolve posts and the row leaves the open list", async () => {
    let resolved = false;
    const list = mock(async () =>
      reply(200, {
        items: resolved ? [] : [issue(1)],
        nextCursor: null,
        openCount: resolved ? 0 : 1,
      }),
    );
    const resolve = mock(async () => {
      resolved = true;
      return reply(204);
    });
    renderWithClient(<Issues />, {
      issues: { $get: list, ":id": { resolve: { $post: resolve } } },
    });
    const user = userEvent.setup();

    expect(await screen.findByText("fit: Ollama request timed out 1")).toBeTruthy();
    expect(screen.getByText("error")).toBeTruthy();
    expect(screen.getByText("job · fit")).toBeTruthy();
    expect(screen.getByText("23 events")).toBeTruthy();
    expect(screen.getByText("first seen 28 Nov")).toBeTruthy();
    expect(screen.getByText("last seen 12m ago")).toBeTruthy();

    await user.click(
      screen.getByRole("button", { name: "Resolve fit: Ollama request timed out 1" }),
    );

    expect(resolve).toHaveBeenCalledWith({ param: { id: issue(1).id } });
    await waitFor(() =>
      expect(screen.queryByText("fit: Ollama request timed out 1")?.textContent).toBeUndefined(),
    );
  });

  test("opening an issue shows its message with line breaks and its details; closing hides them", async () => {
    const message = '[\n  { "path": ["name"] }\n]';
    renderWithClient(<Issues />, {
      issues: {
        $get: mock(async () =>
          reply(200, {
            items: [issue(1, { lastMessage: message, detail: { jobId: "job-77", worker: "w-1" } })],
            nextCursor: null,
            openCount: 1,
          }),
        ),
      },
    });
    const user = userEvent.setup();
    const title = "fit: Ollama request timed out 1";
    const toggle = await screen.findByRole("button", { name: `Details ${title}` });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("job-77")?.textContent).toBeUndefined();

    await user.click(toggle);

    const block = screen.getByText((_, el) => el?.tagName === "PRE" && el.textContent === message);
    expect(block.className).toContain("whitespace-pre-wrap");
    expect(screen.getByText("jobId")).toBeTruthy();
    expect(screen.getByText("job-77")).toBeTruthy();
    expect(screen.getByText("worker")).toBeTruthy();
    expect(screen.getByText("w-1")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: `Hide ${title}` }));

    await waitFor(() => expect(screen.queryByText("job-77")?.textContent).toBeUndefined());
    expect(screen.queryByText("jobId")?.textContent).toBeUndefined();
  });

  test("an issue with no message says so, and Resolve works while it is open", async () => {
    let resolved = false;
    const resolve = mock(async () => {
      resolved = true;
      return reply(204);
    });
    renderWithClient(<Issues />, {
      issues: {
        $get: mock(async () =>
          reply(200, {
            items: resolved ? [] : [issue(1)],
            nextCursor: null,
            openCount: resolved ? 0 : 1,
          }),
        ),
        ":id": { resolve: { $post: resolve } },
      },
    });
    const user = userEvent.setup();
    const title = "fit: Ollama request timed out 1";

    await user.click(await screen.findByRole("button", { name: `Details ${title}` }));
    expect(screen.getByText("No message")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: `Resolve ${title}` }));

    expect(resolve).toHaveBeenCalledWith({ param: { id: issue(1).id } });
    await waitFor(() => expect(screen.queryByText(title)?.textContent).toBeUndefined());
  });

  test("Load more pages issues with the cursor; the Resolved tab lists resolved ones without Resolve", async () => {
    const list = mock(async (arg: { query: { state?: string; cursor?: string } }) => {
      const { state, cursor } = arg.query;
      if (state === "resolved") {
        return reply(200, {
          items: [issue(9, { title: "old trouble", resolvedAt: "2026-11-30T00:00:00.000Z" })],
          nextCursor: null,
          openCount: 2,
        });
      }
      return reply(
        200,
        cursor
          ? { items: [issue(2)], nextCursor: null, openCount: 2 }
          : { items: [issue(1)], nextCursor: "next", openCount: 2 },
      );
    });
    renderWithClient(<Issues />, { issues: { $get: list } });
    const user = userEvent.setup();

    await screen.findByText("fit: Ollama request timed out 1");
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("fit: Ollama request timed out 2")).toBeTruthy();
    expect(list.mock.calls.some((c) => c[0].query.cursor === "next")).toBe(true);

    await user.click(screen.getByRole("tab", { name: "Resolved" }));
    expect(await screen.findByText("old trouble")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Resolve/ })).toBeNull();
  });

  test("no open issues shows the nod", async () => {
    renderWithClient(<Issues />, {
      issues: { $get: mock(async () => reply(200, { items: [], nextCursor: null, openCount: 0 })) },
    });

    const panel = await screen.findByRole("tabpanel");
    expect(
      within(panel).getByText("Attention must be paid — and right now nothing needs it."),
    ).toBeTruthy();
    expect(
      within(panel).getByText("Warnings and errors from willy and its workers show here."),
    ).toBeTruthy();
  });
});
