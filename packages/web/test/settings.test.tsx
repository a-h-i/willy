import { afterEach, describe, expect, mock, test } from "bun:test";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { routeTree } from "../src/router";
import { renderWithClient, reply, signedIn } from "./helpers";

const RANKING = {
  regions: { europe: 1, us_canada: 1, remote: 1, other: 1, unknown: 1 },
  teamSize: { "1-10": 1, "11-50": 1, "51-200": 1, "201+": 1, unknown: 1 },
  qualifyCutoff: 50,
};

function fakeClient() {
  return {
    sources: {
      $get: mock(async () => reply(200, [])),
      ":id": { $put: mock(async () => reply(200, {})) },
    },
    services: { $get: mock(async () => reply(200, [])) },
    settings: {
      blocklist: { $get: mock(async () => reply(200, { domains: [] })) },
      ranking: { $get: mock(async () => reply(200, RANKING)) },
      llm: {
        $get: mock(async () =>
          reply(200, {
            qualify: { provider: "ollama", model: "qwen3:32b", fragment: "" },
            facts: { provider: "ollama", model: "qwen3:32b" },
          }),
        ),
        status: {
          $get: mock(async () =>
            reply(200, { qualify: { model: "qwen3:32b", queuedFits: 0, offeredBy: 1 } }),
          ),
        },
      },
      leads: {
        $get: mock(async () =>
          reply(200, { probablyColdDays: 21, postSearch: false, postRetentionDays: 365 }),
        ),
        $put: mock(async () =>
          reply(200, { probablyColdDays: 30, postSearch: false, postRetentionDays: 365 }),
        ),
      },
    },
    signals: { "flag-counts": { $get: mock(async () => reply(200, {})) } },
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

    await user.click(await screen.findByRole("tab", { name: "Services and rules" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ section: "services" }));
    expect(await screen.findByRole("heading", { name: "Services and rules" })).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "Worker tokens" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ section: "workers" }));
    expect(screen.getByRole("heading", { name: "Worker tokens" })).toBeTruthy();
  });

  test("leaving Settings with unsaved service edits asks first", async () => {
    const fake = fakeClient();
    fake.services.$get = mock(async () =>
      reply(200, [
        {
          slug: "web-design",
          name: "Web design",
          pitch: "",
          priceNotes: "",
          targetSignals: [],
          disqualifiers: [],
          priorityWeight: 0.5,
          active: true,
          rules: [],
          llmThreshold: 25,
        },
      ]),
    );
    const { router } = renderAt("/settings?section=services", fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Web design" }));
    await user.click(await screen.findByRole("button", { name: "Edit Web design" }));
    await user.type(screen.getByLabelText("Name"), " studio");
    await user.click(screen.getByRole("tab", { name: "Sources" }));

    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    expect(router.state.location.search).toEqual({ section: "services" });
    await user.click(within(dialog).getByRole("button", { name: "Stay" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Web design studio");

    await user.click(screen.getByRole("tab", { name: "Sources" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Leave without saving?" })).getByRole(
        "button",
        { name: "Leave" },
      ),
    );
    await waitFor(() => expect(router.state.location.search).toEqual({ section: "sources" }));
  });

  test("leaving Settings without unsaved edits does not ask", async () => {
    const { router } = renderAt("/settings?section=services");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("tab", { name: "Sources" }));

    await waitFor(() => expect(router.state.location.search).toEqual({ section: "sources" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("the arrow keys move between sections", async () => {
    const { router } = renderAt("/settings?section=sources");
    const user = userEvent.setup();

    const first = await screen.findByRole("tab", { name: "Sources" });
    await act(async () => first.focus());
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(router.state.location.search).toEqual({ section: "services" }));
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

    const cite = createRouter({
      routeTree,
      history: createMemoryHistory({
        initialEntries: ["/leads/6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11?cite=1"],
      }),
    });
    await cite.load();
    expect(cite.state.matches.at(-1)?.search).toEqual({ cite: undefined });
  });

  test("the probably-cold field shows the saved days, saves a new value, and refuses 0 without calling the API", async () => {
    const { fake } = renderAt("/settings?section=ranking");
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
      json: { probablyColdDays: 30, postSearch: false, postRetentionDays: 365 },
    });
    expect(await screen.findByText("Leads saved")).toBeTruthy();
    await waitFor(() => expect(days.getAttribute("aria-invalid")).toBeNull());
  });
});
