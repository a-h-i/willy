import { describe, expect, mock, test } from "bun:test";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { routeTree } from "../src/router";
import { renderWithClient, reply, signedIn } from "./helpers";
import { insights, serviceRow, signalRow, signals } from "./insights-fixtures";

type Query = { query: { period: string; service?: string } };

function render(
  path: string,
  {
    data = insights(),
    body = signals(),
  }: { data?: ReturnType<typeof insights>; body?: ReturnType<typeof signals> } = {},
) {
  const get = mock(async () => reply(200, data));
  const sig = mock(async (_arg: Query) => reply(200, body));
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const { unmount } = renderWithClient(
    <RouterProvider router={router} />,
    signedIn({ insights: { $get: get, signals: { $get: sig } } }),
  );
  return { router, get, sig, unmount };
}

const table = () => screen.findByRole("table", { name: "Signals" });

describe("insights signals card", () => {
  test("Signals asks for All by default and for one service when chosen", async () => {
    const { router, sig } = render("/insights");
    await table();
    expect(sig.mock.calls[0]?.[0]).toEqual({ query: { period: "90d" } });
    await userEvent.setup().selectOptions(screen.getByLabelText("Service"), "Data sovereignty");
    await waitFor(() =>
      expect(sig.mock.calls.at(-1)?.[0]).toEqual({
        query: { period: "90d", service: "data-sovereignty" },
      }),
    );
    expect(router.state.location.search).toEqual({ service: "data-sovereignty" });
  });

  test("a feature row shows leads, rates with counts and signed differences", async () => {
    render("/insights", {
      body: signals({ rows: [signalRow({ replyDeltaPts: 9, winDeltaPts: -4 })] }),
    });
    const row = within(await table()).getByRole("row", { name: /hosting:hetzner/ });
    expect(within(row).getByRole("rowheader").textContent).toContain("hosting:hetzner");
    expect(within(row).getByText("31")).toBeTruthy();
    const replied = within(row).getByText("13/31").closest("td") as HTMLElement;
    expect(within(replied).getByText("42%")).toBeTruthy();
    expect(within(row).getByText("+9 pts").className).toContain("text-delta-up");
    expect(within(row).getByText("−4 pts").className).toContain("text-delta-down");
  });

  test("a difference of one point reads +1 pt", async () => {
    render("/insights", { body: signals({ rows: [signalRow({ replyDeltaPts: 1 })] }) });
    expect(within(await table()).getByText("+1 pt")).toBeTruthy();
  });

  test("rows with too few are folded behind a count and greyed when shown", async () => {
    render("/insights", {
      body: signals({
        rows: [
          signalRow(),
          signalRow({ feature: "cdn:fastly", leads: 4, leadsWithout: 60 }),
          signalRow({ feature: "tls:zerossl", leads: 30, leadsWithout: 3 }),
        ],
      }),
    });
    const t = await table();
    expect(within(t).queryByText("cdn:fastly")).toBeNull();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Show 2 with too few to tell" }));
    const row = within(t).getByRole("row", { name: /cdn:fastly/ });
    expect(within(row).getByText("too few to tell")).toBeTruthy();
    expect(within(row).getByText("cdn:fastly").className).toContain("text-ink-faint");
    await userEvent.setup().click(screen.getByRole("button", { name: "Hide" }));
    expect(within(t).queryByText("cdn:fastly")).toBeNull();
  });

  test("with no comparable row there is no table until the fold opens, and the button says so", async () => {
    render("/insights", {
      body: signals({ rows: [signalRow({ feature: "cdn:fastly", leads: 4, leadsWithout: 60 })] }),
    });
    const button = await screen.findByRole("button", { name: "Show 1 with too few to tell" });
    expect(screen.queryByRole("table", { name: "Signals" })).toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await userEvent.setup().click(button);
    expect(await table()).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide" }).getAttribute("aria-expanded")).toBe("true");
  });

  test("the scrolling table card is focusable and named", async () => {
    render("/insights");
    const region = (await table()).closest("section") as HTMLElement;
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.getAttribute("aria-label")).toBe("Signals table");
  });

  test("vs without with no leads without shows a dash", async () => {
    render("/insights", {
      body: signals({
        rows: [
          signalRow({ leadsWithout: 0, repliedWithout: 0, replyDeltaPts: null, winDeltaPts: null }),
        ],
      }),
    });
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: /Show 1 with too few/ }));
    const row = within(await table()).getByRole("row", { name: /hosting:hetzner/ });
    expect(within(row).getAllByText("—").length).toBeGreaterThanOrEqual(2);
  });

  test("a service with too few contacted leads greys the table with one notice", async () => {
    render("/insights?service=data-sovereignty", { body: signals({ base: 6 }) });
    expect(
      await screen.findByText(
        "Too few contacted leads pitched Data sovereignty in this period to tell.",
      ),
    ).toBeTruthy();
    expect((await table()).closest(".text-ink-faint")).not.toBeNull();
  });

  test("an unknown service in the address shows All and is never sent", async () => {
    const { router, sig, get } = render("/insights?service=nope");
    await table();
    for (const call of sig.mock.calls) expect(call[0].query.service).toBeUndefined();
    expect(get.mock.calls.length).toBe(1);
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect((screen.getByLabelText("Service") as HTMLSelectElement).value).toBe("");
  });

  test("a period without the selected service falls back to All", async () => {
    const { router, sig } = render("/insights?service=data-sovereignty", {
      data: insights({
        services: { rows: [serviceRow({ slug: "other", name: "Other" })], unlistedWon: 0 },
      }),
    });
    await table();
    for (const call of sig.mock.calls) expect(call[0].query.service).toBeUndefined();
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });

  test("the evidence caption counts the leads left out", async () => {
    for (const [n, text] of [
      [0, null],
      [1, "1 contacted lead had none by its contact and is left out."],
      [4, "4 contacted leads had none by their contact and are left out."],
    ] as const) {
      const { unmount } = render("/insights", { body: signals({ withoutEvidence: n }) });
      await table();
      const caption = screen.getByText(/Evidence willy has since dropped no longer counts\./);
      if (text) expect(caption.textContent).toContain(text);
      else expect(caption.textContent).not.toContain("left out");
      unmount();
    }
  });

  test("a service with no contacted leads shows the notice alone", async () => {
    render("/insights?service=data-sovereignty", { body: signals({ rows: [], base: 0 }) });
    expect(
      await screen.findByText(/Too few contacted leads pitched Data sovereignty/),
    ).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Signals" })).toBeNull();
  });

  test("the service select keeps one focus ring on its pill", async () => {
    render("/insights");
    const select = await screen.findByLabelText("Service");
    expect(select.className).toContain("focus-visible:shadow-none");
    expect(select.closest("label")?.className).toContain("has-[:focus-visible]:shadow-focus");
  });

  test("no contacted leads with evidence shows the empty state", async () => {
    render("/insights", { body: signals({ rows: [], base: 0 }) });
    expect(
      await screen.findByText("No contacted leads with evidence in this period."),
    ).toBeTruthy();
  });
});
