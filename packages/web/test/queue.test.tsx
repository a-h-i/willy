import { describe, expect, mock, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { entryTime } from "../src/format";
import { Queue } from "../src/system/queue";
import { renderWithClient, reply } from "./helpers";

const stage = (over: object = {}) => ({
  waiting: 0,
  running: 0,
  oldestWaitingSince: null,
  groups: [],
  ...over,
});

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const queue = (stages: object = {}, ready = 45, reevaluation: object = {}) =>
  mock(async () =>
    reply(200, {
      stages: { ingest: stage(), enrich: stage(), fit: stage(), ...stages },
      ready,
      reevaluation: { waiting: 0, oldestWaitingSince: null, ...reevaluation },
    }),
  );

const renderQueue = (stages?: object, ready?: number, reevaluation?: object) =>
  renderWithClient(<Queue />, {
    pipelines: { queue: { $get: queue(stages, ready, reevaluation) } },
  });

describe("queue", () => {
  const backlogLine = (text: string) =>
    screen.findByText((_, el) => el?.tagName === "P" && el.textContent === text);

  test("shows the re-evaluation backlog line with the oldest wait as the table shows it, and its time on hover", async () => {
    const oldest = minutesAgo(6);
    renderQueue({}, 45, { waiting: 12, oldestWaitingSince: oldest });
    const line = await backlogLine("12 companies waiting for re-evaluation · oldest 6 min");
    const wait = within(line).getByText("6 min");
    expect(wait.getAttribute("datetime")).toBe(oldest);
    expect(wait.getAttribute("title")).toBe(entryTime(oldest));
  });

  test("one company waiting is named in the singular", async () => {
    renderQueue({}, 45, { waiting: 1, oldestWaitingSince: minutesAgo(0) });
    expect(
      await backlogLine("1 company waiting for re-evaluation · oldest under a minute"),
    ).toBeTruthy();
  });

  test("shows the empty line when no company waits for re-evaluation", async () => {
    renderQueue();
    expect(await screen.findByText("No companies waiting for re-evaluation")).toBeTruthy();
  });

  test("one table lists each stage's groups with waiting, running and the stage's oldest wait", async () => {
    renderQueue({
      enrich: stage({
        waiting: 336,
        running: 2,
        oldestWaitingSince: minutesAgo(20 * 60 + 5),
        groups: [
          { key: "enrich_subdomains", label: "Subdomains", waiting: 114, running: 2 },
          { key: "enrich_github", label: "GitHub", waiting: 111, running: 0 },
        ],
      }),
    });

    const table = await screen.findByRole("table", { name: "Queue" });
    for (const name of ["waiting", "running", "oldest"]) {
      expect(within(table).getByRole("columnheader", { name })).toBeTruthy();
    }
    const row = within(table).getByRole("row", { name: /Subdomains/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((c) => c.textContent),
    ).toEqual(["114", "2", ""]);
    expect(within(row).getByRole("rowheader", { name: "Subdomains" })).toBeTruthy();
    const stageRow = within(table).getByRole("row", { name: /Enrich/ });
    expect(within(stageRow).getByText("20 h")).toBeTruthy();
    expect(within(table).getByRole("row", { name: /GitHub/ })).toBeTruthy();
  });

  test("every stage appears in order, ingest then enrich then fit", async () => {
    renderQueue();

    const table = await screen.findByRole("table", { name: "Queue" });
    const stages = within(table)
      .getAllByRole("rowheader")
      .map((h) => h.textContent);
    expect(stages.slice(0, 3)).toEqual(["Ingest", "Enrich", "Fit"]);
  });

  test("a stage with no work says nothing is queued", async () => {
    renderQueue({
      ingest: stage({
        waiting: 3,
        oldestWaitingSince: minutesAgo(6),
        groups: [{ key: "a", label: "YC directory", waiting: 3, running: 0 }],
      }),
    });

    const table = await screen.findByRole("table", { name: "Queue" });
    expect(within(table).getByRole("row", { name: /YC directory/ })).toBeTruthy();
    expect(within(table).getByText("6 min")).toBeTruthy();
    expect(within(table).getAllByText("Nothing queued")).toHaveLength(2);
  });

  test("a stage with only running jobs shows no oldest wait", async () => {
    renderQueue({
      fit: stage({
        running: 1,
        groups: [{ key: "s", label: "Data sovereignty", waiting: 0, running: 1 }],
      }),
    });

    const table = await screen.findByRole("table", { name: "Queue" });
    const row = within(table).getByRole("row", { name: /Data sovereignty/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((c) => c.textContent),
    ).toEqual(["0", "1", ""]);
    const stageRow = within(table).getByRole("row", { name: /Fit/ });
    expect(within(stageRow).queryByText(/\d+ (min|h|d)|under a minute/)).toBeNull();
  });

  test("a truncated label can be read in full from its title", async () => {
    const label = "Production readiness review for a very long service name";
    renderQueue({
      fit: stage({ waiting: 1, groups: [{ key: "s", label, waiting: 1, running: 0 }] }),
    });

    expect((await screen.findByRole("rowheader", { name: label })).getAttribute("title")).toBe(
      label,
    );
  });

  test("the heading says how many leads are ready to review", async () => {
    renderQueue({}, 45);

    expect(await screen.findByText("45 leads ready to review")).toBeTruthy();
  });

  test("a failed load says so", async () => {
    renderWithClient(<Queue />, {
      pipelines: { queue: { $get: mock(async () => reply(500)) } },
    });

    expect(await screen.findByText("Could not load the queue.")).toBeTruthy();
  });
});
