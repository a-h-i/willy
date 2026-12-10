import { describe, expect, mock, test } from "bun:test";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { routeTree } from "../src/router";
import { renderWithClient, reply, signedIn } from "./helpers";
import { insights, median, serviceRow } from "./insights-fixtures";

function render(services: Parameters<typeof insights>[0] = {}) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/insights"] }),
  });
  const get = mock(async () => reply(200, insights(services)));
  renderWithClient(<RouterProvider router={router} />, signedIn({ insights: { $get: get } }));
}

const servicesTable = () => screen.findByRole("table", { name: "Services" });

describe("insights services card", () => {
  test("a service row shows ready apart, contacted, the reply rate, won, lost, the win rate and time to close", async () => {
    render({
      services: {
        rows: [
          serviceRow({
            ready: 41,
            contacted: 19,
            replied: 9,
            talking: 5,
            won: 3,
            wonPitched: 2,
            lost: 7,
            toClose: median(30, 4),
          }),
        ],
        unlistedWon: 0,
      },
    });
    const row = within(await servicesTable()).getByRole("row", { name: /Data sovereignty/ });
    expect(within(row).getByText("(41)").className).toContain("text-ink-muted");
    expect(within(row).getByText("19")).toBeTruthy();
    const replied = within(row).getByText("9/19").closest("td") as HTMLElement;
    expect(within(replied).getByText("47%")).toBeTruthy();
    expect(within(row).getByText("3")).toBeTruthy();
    expect(within(row).getByText("7")).toBeTruthy();
    const win = within(row).getByText("2/19").closest("td") as HTMLElement;
    expect(within(win).getByText("11%")).toBeTruthy();
    expect(within(row).getByText("30 d")).toBeTruthy();
    expect(within(row).getByText(/4 closed/)).toBeTruthy();
  });

  test("the unlisted row shows only its wins and says it is not a willy service", async () => {
    render({ services: { rows: [serviceRow()], unlistedWon: 3 } });
    const row = within(await servicesTable()).getByRole("row", { name: /Unlisted service/ });
    expect(
      within(row).getByText("Wins where the client bought something willy doesn't list."),
    ).toBeTruthy();
    const cells = within(row).getAllByRole("cell");
    expect(cells.map((c) => c.textContent)).toEqual(["—", "—", "—", "—", "3", "—", "—", "—"]);
    const trigger = within(row).getByLabelText("Not a willy service");
    const user = userEvent.setup();
    while (document.activeElement !== trigger) await user.tab();
    expect(await screen.findByRole("tooltip")).toBeTruthy();
    expect((await screen.findByRole("tooltip")).textContent).toBe("Not a willy service");
  });

  test("no unlisted wins, no unlisted row", async () => {
    render({ services: { rows: [serviceRow()], unlistedWon: 0 } });
    await servicesTable();
    expect(screen.queryByText("Unlisted service")).toBeNull();
  });

  test("a service under the sample size is greyed and tagged", async () => {
    render({ services: { rows: [serviceRow({ contacted: 6, replied: 3 })], unlistedWon: 0 } });
    const row = within(await servicesTable()).getByRole("row", { name: /Data sovereignty/ });
    expect(within(row).getByText("too few to tell")).toBeTruthy();
    expect(within(row).getByText("Data sovereignty").className).toContain("text-ink-faint");
  });

  test("nothing contacted shows the salesman's door", async () => {
    render({ services: { rows: [], unlistedWon: 0 } });
    expect(await screen.findByText("Nobody's been called on yet.")).toBeTruthy();
    expect(screen.getByText("Every salesman starts with one door.")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Services" })).toBeNull();
  });

  test("ready-only rows show the door above the table", async () => {
    render({
      services: {
        rows: [serviceRow({ ready: 98, contacted: 0, replied: 0, won: 0, wonPitched: 0 })],
        unlistedWon: 0,
      },
    });
    expect(await screen.findByText("Nobody's been called on yet.")).toBeTruthy();
    expect(await servicesTable()).toBeTruthy();
  });

  test("a contacted service hides the door", async () => {
    render({ services: { rows: [serviceRow()], unlistedWon: 0 } });
    await servicesTable();
    expect(screen.queryByText("Nobody's been called on yet.")).toBeNull();
  });

  test("a win with no contact hides the door", async () => {
    render({
      services: {
        rows: [serviceRow({ ready: 5, contacted: 0, replied: 0, won: 1 })],
        unlistedWon: 0,
      },
    });
    await servicesTable();
    expect(screen.queryByText("Nobody's been called on yet.")).toBeNull();
  });
});
