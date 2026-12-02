import { describe, expect, mock, test } from "bun:test";
import { screen, within } from "@testing-library/react";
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

const queue = (stages: object = {}, ready = 45) =>
  mock(async () =>
    reply(200, {
      stages: { ingest: stage(), enrich: stage(), fit: stage(), ...stages },
      ready,
    }),
  );

const renderQueue = (stages?: object, ready?: number) =>
  renderWithClient(<Queue />, { pipelines: { queue: { $get: queue(stages, ready) } } });

describe("queue", () => {
  test("each stage card shows its totals, its groups and how long the oldest job waits", async () => {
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

    const card = await screen.findByRole("region", { name: "Enrich" });
    expect(within(card).getByText("336 waiting · 2 running")).toBeTruthy();
    expect(within(card).getByRole("columnheader", { name: "signal" })).toBeTruthy();
    const row = within(card).getByRole("row", { name: /Subdomains/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((c) => c.textContent),
    ).toEqual(["114", "2"]);
    expect(within(card).getByText("oldest waits 20 h")).toBeTruthy();
  });

  test("running is left out of the total when nothing runs", async () => {
    renderQueue({
      ingest: stage({
        waiting: 3,
        oldestWaitingSince: minutesAgo(6),
        groups: [{ key: "a", label: "YC directory", waiting: 3, running: 0 }],
      }),
    });

    const card = await screen.findByRole("region", { name: "Ingest" });
    expect(within(card).getByText("3 waiting")).toBeTruthy();
    expect(within(card).getByText("oldest waits 6 min")).toBeTruthy();
    expect(within(card).getByRole("columnheader", { name: "source" })).toBeTruthy();
  });

  test("a stage with no work says nothing is queued and lists no rows", async () => {
    renderQueue();

    const card = await screen.findByRole("region", { name: "Fit" });
    expect(within(card).getByText("Nothing queued")).toBeTruthy();
    expect(within(card).queryByRole("row")).toBeNull();
    expect(within(card).queryByText(/oldest waits/)).toBeNull();
  });

  test("a stage with only running jobs shows no oldest wait", async () => {
    renderQueue({
      fit: stage({
        running: 1,
        groups: [{ key: "s", label: "Data sovereignty", waiting: 0, running: 1 }],
      }),
    });

    const card = await screen.findByRole("region", { name: "Fit" });
    expect(within(card).getByText("0 waiting · 1 running")).toBeTruthy();
    expect(within(card).queryByText(/oldest waits/)).toBeNull();
  });

  test("the ready node counts the leads to review", async () => {
    renderQueue({}, 45);

    expect(await screen.findByText("45")).toBeTruthy();
    expect(screen.getByText("leads to review")).toBeTruthy();
  });

  test("a failed load says so", async () => {
    renderWithClient(<Queue />, {
      pipelines: { queue: { $get: mock(async () => reply(500)) } },
    });

    expect(await screen.findByText("Could not load the queue.")).toBeTruthy();
  });
});
