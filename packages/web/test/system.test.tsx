import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Backlog } from "../src/system/backlog";
import { Issues } from "../src/system/issues";
import { renderWithClient, reply } from "./helpers";

const pipeline = (over: object = {}) => ({
  runId: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a01",
  source: "European remote companies",
  startedAt: "2026-12-01T09:12:00.000Z",
  stages: { admitted: 412, enriching: 37, settled: 375, fitted: 251, ready: 18 },
  etaSeconds: 2400,
  ...over,
});

const pipelines = (items: object[], totals = { fitting: 394, activeRuns: items.length }) =>
  mock(async () => reply(200, { items, nextCursor: null, totals }));

describe("backlog", () => {
  test("a pipeline card shows four stages, each bar against the admitted total", async () => {
    const stages = { admitted: 500, enriching: 181, settled: 319, fitted: 319, ready: 18 };
    renderWithClient(<Backlog />, { pipelines: { $get: pipelines([pipeline({ stages })]) } });

    expect(await screen.findByText("European remote companies")).toBeTruthy();
    expect(screen.getByText("394 companies in new across 1 source run")).toBeTruthy();
    expect(screen.getByText("about 40 min left")).toBeTruthy();
    expect(screen.getAllByText("319 / 500")).toHaveLength(2);
    expect(screen.getByText("181 in progress")).toBeTruthy();
    expect(screen.getByText("319 judged so far")).toBeTruthy();
    expect(screen.getByText("of 319 fitted")).toBeTruthy();
    expect(screen.getByText("from the source list")).toBeTruthy();
    expect(screen.queryByText("settled")).toBeNull();
    for (const name of ["enriched", "fitted"]) {
      const bar = screen.getByRole("progressbar", { name: `European remote companies ${name}` });
      expect(bar.getAttribute("value")).toBe("319");
      expect(bar.getAttribute("max")).toBe("500");
    }
  });

  test("a pipeline with work left and no estimate waits for a worker", async () => {
    renderWithClient(<Backlog />, {
      pipelines: { $get: pipelines([pipeline({ etaSeconds: null })]) },
    });

    expect(await screen.findByText("waiting for a worker")).toBeTruthy();
    expect(screen.queryByText("no estimate yet")).toBeNull();
  });

  test("a pipeline with no estimate and no queued jobs waits for the next sweep", async () => {
    renderWithClient(<Backlog />, {
      pipelines: { $get: pipelines([pipeline({ etaSeconds: 0 })]) },
    });

    expect(await screen.findByText("waiting for the next sweep")).toBeTruthy();
  });

  test("no active pipelines says nothing is in flight and how many companies are still new", async () => {
    renderWithClient(<Backlog />, {
      pipelines: { $get: pipelines([], { fitting: 12, activeRuns: 0 }) },
    });

    expect(await screen.findByText("Nothing in flight.")).toBeTruthy();
    expect(screen.getByText(/12 companies still in new/)).toBeTruthy();
  });
});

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
