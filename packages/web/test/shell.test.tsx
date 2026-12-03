import { describe, expect, test } from "bun:test";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { routeTree } from "../src/router";
import { renderWithClient, signedIn } from "./helpers";

/** A client whose every call stays pending, for screens whose data these tests ignore. */
function pendingClient(): object {
  const handler: ProxyHandler<() => void> = {
    get: (_target, key) => (key === "then" ? undefined : new Proxy(() => {}, handler)),
    apply: () => new Promise(() => {}),
  };
  return new Proxy(() => {}, handler);
}

function renderAt(path: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const { unmount } = renderWithClient(
    <RouterProvider router={router} />,
    signedIn(pendingClient()),
  );
  return { router, unmount };
}

describe("shell", () => {
  test("the rail links Leads, System and Settings and marks the current page", async () => {
    const { router } = renderAt("/system");
    const rail = await screen.findByRole("navigation", { name: "Main" });
    const leads = within(rail).getByRole("link", { name: "Leads" });
    const system = within(rail).getByRole("link", { name: "System" });
    const settings = within(rail).getByRole("link", { name: "Settings" });

    expect(leads.getAttribute("href")).toBe("/");
    expect(system.getAttribute("href")).toBe("/system");
    expect(settings.getAttribute("href")).toBe("/settings");
    expect(system.getAttribute("aria-current")).toBe("page");
    expect(leads.getAttribute("aria-current")).toBeNull();
    expect(settings.getAttribute("aria-current")).toBeNull();

    await userEvent.setup().click(settings);
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
    expect(settings.getAttribute("aria-current")).toBe("page");
    expect(system.getAttribute("aria-current")).toBeNull();
  });

  test("the rail's links are Leads, Offer, System, Settings in that order", async () => {
    renderAt("/");
    const rail = await screen.findByRole("navigation", { name: "Main" });
    const names = within(rail)
      .getAllByRole("link")
      .map((link) => link.getAttribute("aria-label"))
      .filter((name) => name !== "willy home" && !name?.startsWith("Signed in"));
    expect(names).toEqual(["Leads", "Offer", "System", "Settings"]);
  });

  test("on the Offer page only Offer is the current page", async () => {
    renderAt("/offer");
    const rail = await screen.findByRole("navigation", { name: "Main" });
    const current = [...rail.querySelectorAll('[aria-current="page"]')].map((el) =>
      el.getAttribute("aria-label"),
    );
    expect(current).toEqual(["Offer"]);
  });

  test("the w mark takes you to the Leads board", async () => {
    const { router } = renderAt("/settings");
    const rail = await screen.findByRole("navigation", { name: "Main" });
    const home = within(rail).getByRole("link", { name: "willy home" });

    await userEvent.setup().click(home);
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  test("on the Leads page only Leads is the current page", async () => {
    renderAt("/");
    const rail = await screen.findByRole("navigation", { name: "Main" });
    const current = [...rail.querySelectorAll('[aria-current="page"]')].map((el) =>
      el.getAttribute("aria-label"),
    );
    expect(current).toEqual(["Leads"]);
  });

  test("a lead page keeps Leads current", async () => {
    renderAt("/leads/6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11");
    const rail = await screen.findByRole("navigation", { name: "Main" });
    expect(within(rail).getByRole("link", { name: "Leads" }).getAttribute("aria-current")).toBe(
      "page",
    );
  });

  test("Insights is in the rail between System and Settings, disabled, and says it arrives in a later version", async () => {
    const { router } = renderAt("/");
    const rail = await screen.findByRole("navigation", { name: "Main" });
    const labels = [...rail.querySelectorAll("[aria-label]")].map((el) =>
      el.getAttribute("aria-label"),
    );
    expect(labels).toEqual([
      "willy home",
      "Leads",
      "Offer",
      "System",
      "Insights",
      "Signed in as Linda Loman",
      "Settings",
    ]);

    expect(within(rail).queryByRole("link", { name: "Insights" })).toBeNull();
    const insights = within(rail).getByRole("button", { name: "Insights" });
    expect(insights.getAttribute("aria-disabled")).toBe("true");

    act(() => insights.focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe("Insights arrive in a later version");

    await userEvent.setup().click(insights);
    expect(router.state.location.pathname).toBe("/");
  });

  test("an unknown path offers the way home", async () => {
    const { router } = renderAt("/nowhere");
    const home = await screen.findByRole("link", { name: "Go to Leads" });
    expect(screen.getByRole("heading", { name: "Nothing lives at this address." })).toBeTruthy();

    await userEvent.setup().click(home);
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  test("every page opens with one level-one heading", async () => {
    const pages: [string, string][] = [
      ["/", "Leads"],
      ["/offer", "Offer"],
      ["/system", "System"],
      ["/settings", "Settings"],
      ["/nowhere", "Nothing lives at this address."],
    ];
    for (const [path, title] of pages) {
      const { unmount } = renderAt(path);
      expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe(title);
      expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      unmount();
    }
  });
});
