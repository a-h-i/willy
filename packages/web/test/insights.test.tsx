import { describe, expect, mock, test } from "bun:test";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { days, percent, points } from "../src/insights/format";
import { routeTree } from "../src/router";
import { renderWithClient, reply, signedIn } from "./helpers";
import { insights, median, sourceRow } from "./insights-fixtures";

function render(path: string, body = insights()) {
  const get = mock(async (_arg: { query: { period: string } }) => reply(200, body));
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithClient(<RouterProvider router={router} />, signedIn({ insights: { $get: get } }));
  return { router, get };
}

const sourcesTable = () => screen.findByRole("table", { name: "Sources" });

describe("insights page", () => {
  test("the rail links to Insights and marks it current on its page", async () => {
    render("/insights");
    const rail = await screen.findByRole("navigation", { name: "Main" });
    const link = within(rail).getByRole("link", { name: "Insights" });
    expect(link.getAttribute("href")).toBe("/insights");
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  test("the page asks for the last 90 days by default and refetches when the period changes", async () => {
    const { router, get } = render("/insights");
    await sourcesTable();
    expect(get.mock.calls[0]?.[0]).toEqual({ query: { period: "90d" } });

    await userEvent.setup().selectOptions(screen.getByLabelText("Period"), "Last 12 months");
    await waitFor(() => expect(get.mock.calls.at(-1)?.[0]).toEqual({ query: { period: "12m" } }));
    expect(router.state.location.search).toEqual({ period: "12m" });
  });

  test("an unknown period in the address shows the last 90 days", async () => {
    const { get } = render("/insights?period=7d");
    await sourcesTable();
    expect(get.mock.calls[0]?.[0]).toEqual({ query: { period: "90d" } });
    expect((screen.getByLabelText("Period") as HTMLSelectElement).value).toBe("90d");
  });

  test("an unknown period alone leaves the address at /insights", async () => {
    const { router } = render("/insights?period=7d");
    await sourcesTable();
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.pathname).toBe("/insights");
  });

  test("a failed load says so", async () => {
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/insights"] }),
    });
    renderWithClient(
      <RouterProvider router={router} />,
      signedIn({ insights: { $get: async () => reply(500) } }),
    );
    expect(await screen.findByText("Could not load insights.")).toBeTruthy();
  });

  test("a source row shows counts, shares and conversions", async () => {
    render("/insights");
    const row = within(await sourcesTable()).getByRole("row", { name: /YC directory/ });
    const ready = within(row).getByText("46").closest("td") as HTMLElement;
    expect(within(ready).getByText("11%")).toBeTruthy();
    expect(within(row).getByText("2.1 d")).toBeTruthy();
    expect(within(row).getByText("34 d")).toBeTruthy();
    expect(within(row).getByText(/7 closed/)).toBeTruthy();
  });

  test("a source under the sample size is greyed and tagged too few to tell", async () => {
    render("/insights", insights({ sources: [sourceRow({ admitted: 6 })] }));
    const row = within(await sourcesTable()).getByRole("row", { name: /YC directory/ });
    expect(within(row).getByText("too few to tell")).toBeTruthy();
    expect(within(row).getByText("YC directory").className).toContain("text-ink-faint");
    expect(within(row).getByText("too few to tell").closest(".text-ink-faint")).toBeNull();
  });

  test("a conversion over fewer than ten is greyed while the row is not", async () => {
    render("/insights", insights({ sources: [sourceRow({ ready: 8, contacted: 4 })] }));
    const row = within(await sourcesTable()).getByRole("row", { name: /YC directory/ });
    expect(within(row).queryByText("too few to tell")).toBeNull();
    const contacted = within(row).getByText("4").closest("td") as HTMLElement;
    expect(within(contacted).getByText("50%").className).toContain("text-ink-faint");
    const ready = within(row).getByText("8").closest("td") as HTMLElement;
    expect(within(ready).getByText("2%").className).not.toContain("text-ink-faint");
  });

  test("a rate over zero shows a dash", async () => {
    render(
      "/insights",
      insights({ sources: [sourceRow({ ready: 0, contacted: 0, toReady: median(null, 0) })] }),
    );
    const row = within(await sourcesTable()).getByRole("row", { name: /YC directory/ });
    const contacted = within(row).getAllByRole("cell")[3] as HTMLElement;
    expect(within(contacted).getByText("—")).toBeTruthy();
    expect(within(row).getAllByText("—").length).toBeGreaterThan(1);
    expect(row.textContent).not.toContain("NaN");
  });

  test("nothing admitted shows the empty state", async () => {
    render("/insights", insights({ sources: [] }));
    expect(await screen.findByText("No companies came in during this period.")).toBeTruthy();
  });
});

describe("format edges", () => {
  test("days switch to whole numbers after rounding", () => {
    expect(days(9.96)).toBe("10 d");
    expect(days(9.94)).toBe("9.9 d");
    expect(days(2.1)).toBe("2.1 d");
    expect(days(34)).toBe("34 d");
    expect(days(null)).toBe("—");
  });

  test("points take sign and tone from the rounded value", () => {
    expect(points(-0.4)).toEqual({ text: "0 pts", tone: "flat" });
    expect(points(-1)).toEqual({ text: "−1 pt", tone: "down" });
    expect(points(1)).toEqual({ text: "+1 pt", tone: "up" });
    expect(points(9.2)).toEqual({ text: "+9 pts", tone: "up" });
    expect(points(null)).toEqual({ text: "—", tone: "flat" });
  });

  test("a percent rounds, and a zero base is a dash", () => {
    expect(percent(9, 19)).toBe("47%");
    expect(percent(0, 0)).toBe("—");
  });
});
