import { afterEach, describe, expect, mock, test } from "bun:test";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { routeTree } from "../src/router";
import { renderWithClient, reply, signedIn } from "./helpers";

function fakeClient() {
  return {
    sources: {
      $get: mock(async () => reply(200, [])),
      ":id": { $put: mock(async () => reply(200, {})) },
    },
    services: { $get: mock(async () => reply(200, [])) },
    settings: {
      blocklist: { $get: mock(async () => reply(200, { domains: [] })) },
      leads: {
        $get: mock(async () => reply(200, { probablyColdDays: 21 })),
        $put: mock(async () => reply(200, { probablyColdDays: 30 })),
      },
    },
  };
}

function renderAt(path: string, fake = fakeClient()) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithClient(<RouterProvider router={router} />, signedIn(fake));
  return { router, fake };
}

const scrolled: Array<{ options: unknown }> = [];
let intoView = 0;
const originalScrollTo = Element.prototype.scrollTo;
const originalIntoView = Element.prototype.scrollIntoView;
const originalMatchMedia = window.matchMedia;
function trackScrolling(reduced = false) {
  scrolled.length = 0;
  intoView = 0;
  Element.prototype.scrollTo = function (this: Element, options?: unknown) {
    if (this.getAttribute("role") === "tablist") scrolled.push({ options });
  } as typeof Element.prototype.scrollTo;
  Element.prototype.scrollIntoView = () => {
    intoView += 1;
  };
  window.matchMedia = ((query: string) => ({
    matches: reduced && query.includes("reduce"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
}
afterEach(() => {
  Element.prototype.scrollTo = originalScrollTo;
  Element.prototype.scrollIntoView = originalIntoView;
  window.matchMedia = originalMatchMedia;
});

describe("settings", () => {
  test("the tab strip scrolls to the active tab on load and on change, never the page", async () => {
    trackScrolling();
    renderAt("/settings?section=workers");
    await screen.findByRole("heading", { name: "Worker tokens" });
    expect(scrolled.length).toBeGreaterThan(0);

    const before = scrolled.length;
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "Sources" }));
    await waitFor(() => expect(scrolled.length).toBeGreaterThan(before));
    expect(scrolled.at(-1)?.options).toMatchObject({ behavior: "smooth" });
    expect(intoView).toBe(0);
  });

  test("the tab strip scrolls without animation under reduced motion", async () => {
    trackScrolling(true);
    renderAt("/settings?section=workers");
    await screen.findByRole("heading", { name: "Worker tokens" });
    expect(scrolled.at(-1)?.options).toMatchObject({ behavior: "auto" });
  });

  test("choosing a section changes the URL", async () => {
    const { router } = renderAt("/settings?section=sources");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("tab", { name: "Leads" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ section: "leads" }));
    expect(await screen.findByRole("heading", { name: "Leads" })).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "Worker tokens" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ section: "workers" }));
    expect(screen.getByRole("heading", { name: "Worker tokens" })).toBeTruthy();
  });

  test("settings has no services section", async () => {
    renderAt("/settings?section=sources");
    await screen.findByRole("tab", { name: "Sources" });
    expect(screen.queryByRole("tab", { name: /services/i })).toBeNull();
  });

  test("the arrow keys move between sections", async () => {
    const { router } = renderAt("/settings?section=account");
    const user = userEvent.setup();

    const first = await screen.findByRole("tab", { name: "Account and team" });
    await act(async () => first.focus());
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(router.state.location.search).toEqual({ section: "workers" }));
  });

  test("an unknown section falls back to Sources", async () => {
    renderAt("/settings?section=bogus");

    expect(await screen.findByRole("heading", { name: "Sources" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Sources" }).getAttribute("aria-selected")).toBe("true");
  });

  test("search values that are not valid are dropped, not passed on", async () => {
    const section = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/settings?section=bogus"] }),
    });
    await section.load();
    expect(section.state.matches.at(-1)?.search).toEqual({ section: undefined });
  });

  test("the probably-cold field shows the saved days, saves a new value, and refuses 0 without calling the API", async () => {
    const { fake } = renderAt("/settings?section=leads");
    const user = userEvent.setup();

    const days = (await screen.findByLabelText(
      "Flag as probably cold after (days)",
    )) as HTMLInputElement;
    await waitFor(() => expect(days.value).toBe("21"));
    const save = screen.getByRole("button", { name: "Save leads" });

    await user.clear(days);
    await user.type(days, "0");
    await user.click(save);
    await waitFor(() => expect(days.getAttribute("aria-invalid")).toBe("true"));
    expect(fake.settings.leads.$put).not.toHaveBeenCalled();

    await user.clear(days);
    await user.type(days, "30");
    await user.click(save);
    await waitFor(() => expect(fake.settings.leads.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.leads.$put).toHaveBeenCalledWith({
      json: { probablyColdDays: 30 },
    });
    expect(await screen.findByText("Leads saved")).toBeTruthy();
    await waitFor(() => expect(days.getAttribute("aria-invalid")).toBeNull());
  });

  test("switching tabs with an unsaved probably-cold edit asks first, and Stay keeps the value", async () => {
    renderAt("/settings?section=leads");
    const user = userEvent.setup();

    const days = (await screen.findByLabelText(
      "Flag as probably cold after (days)",
    )) as HTMLInputElement;
    await waitFor(() => expect(days.value).toBe("21"));
    await user.type(days, "5");
    await user.click(screen.getByRole("tab", { name: "Worker tokens" }));

    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await user.click(within(dialog).getByRole("button", { name: "Stay" }));
    expect(
      (screen.getByLabelText("Flag as probably cold after (days)") as HTMLInputElement).value,
    ).toBe("215");
  });

  test("a failed probably-cold save shows a form error", async () => {
    const fake = fakeClient();
    fake.settings.leads.$put = mock(async () => reply(500, {}));
    renderAt("/settings?section=leads", fake);
    const user = userEvent.setup();

    await screen.findByLabelText("Flag as probably cold after (days)");
    await user.click(screen.getByRole("button", { name: "Save leads" }));

    expect(await screen.findByText("Could not save the lead settings.")).toBeTruthy();
  });
});
