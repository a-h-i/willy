import { describe, expect, mock, test } from "bun:test";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { routeTree } from "../src/router";
import { renderWithClient, reply, signedIn } from "./helpers";

const SERVICE = {
  slug: "web-design",
  name: "Web design",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: false,
  activatedAt: null,
  rules: [],
  llmThreshold: 25,
  updatedAt: "2026-12-01T09:30:00.000Z",
  updatedBy: null,
  updatedVia: null,
  profiles: [],
};

const PROFILE = {
  id: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11",
  name: "Scaling SaaS",
  sizeMin: null,
  sizeMax: null,
  regions: [],
  stages: [],
  industries: [],
  roleKinds: [],
  titles: [],
  pains: [],
  triggers: [],
  services: [],
  updatedAt: "2026-12-01T09:30:00.000Z",
  updatedBy: null,
  updatedVia: null,
};

function fakeClient(services: unknown[] = [SERVICE], profiles: unknown[] = []) {
  return {
    services: { $get: mock(async () => reply(200, services)) },
    offer: {
      "who-we-are": { $get: mock(async () => reply(200, null)) },
      profiles: { $get: mock(async () => reply(200, profiles)) },
    },
    sources: {
      $get: mock(async () => reply(200, [])),
      ":id": { $put: mock(async () => reply(200, {})) },
    },
    settings: { blocklist: { $get: mock(async () => reply(200, { domains: [] })) } },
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

describe("offer", () => {
  test("/offer shows the services list", async () => {
    const { router } = renderAt("/offer");
    await act(async () => {
      await router.load();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(screen.getByRole("heading", { level: 1, name: "Offer" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Services" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Web design" })).toBeTruthy();
  });

  test("the Offer page shows Who we are, Services and Customer profiles in that order", async () => {
    const { router } = renderAt("/offer");
    await act(async () => {
      await router.load();
    });

    await screen.findByRole("heading", { level: 2, name: "Customer profiles" });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Who we are",
      "Services",
      "Customer profiles",
    ]);
  });

  test("/settings?section=services lands on /offer", async () => {
    const { router } = renderAt("/settings?section=services");
    await act(async () => {
      await router.load();
    });

    await waitFor(() => expect(router.state.location.pathname).toBe("/offer"));
    expect(await screen.findByRole("button", { name: "Web design" })).toBeTruthy();
    await act(async () => {});
  });

  test("leaving Offer with unsaved service edits asks first", async () => {
    const { router } = renderAt("/offer");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Web design" }));
    await user.click(await screen.findByRole("button", { name: "Edit Web design" }));
    await user.type(screen.getByLabelText("Name"), " studio");
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", {
        name: "System",
      }),
    );

    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    expect(router.state.location.pathname).toBe("/offer");
    await user.click(within(dialog).getByRole("button", { name: "Stay" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Web design studio");

    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", {
        name: "System",
      }),
    );
    await user.click(
      within(await screen.findByRole("dialog", { name: "Leave without saving?" })).getByRole(
        "button",
        { name: "Leave" },
      ),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/system"));
  });

  /** Clicks System in the main navigation. */
  const leave = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", {
        name: "System",
      }),
    );

  test("leaving Offer with an unsaved Who we are text asks first", async () => {
    const { router } = renderAt("/offer");
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Who we are"), "We fix sites.");
    await leave(user);

    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    expect(within(dialog).getByText("Your unsaved changes will be lost.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/offer");
  });

  test("leaving Offer with an unsaved profile edit asks first", async () => {
    const { router } = renderAt("/offer", fakeClient([SERVICE], [PROFILE]));
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Scaling SaaS" }));
    await user.type(await screen.findByLabelText("Pains"), "outages");
    await leave(user);

    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/offer");
  });

  test("leaving Offer with an unsaved edit in a collapsed profile asks first", async () => {
    const { router } = renderAt("/offer", fakeClient([SERVICE], [PROFILE]));
    const user = userEvent.setup();

    const toggle = await screen.findByRole("button", { name: "Scaling SaaS" });
    await user.click(toggle);
    await user.type(await screen.findByLabelText("Pains"), "outages");
    await user.click(toggle);
    await leave(user);

    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/offer");
  });

  test("leaving Offer with an untouched profile form open does not ask", async () => {
    const { router } = renderAt("/offer", fakeClient([SERVICE], [PROFILE]));
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Scaling SaaS" }));
    await screen.findByLabelText("Pains");
    await leave(user);

    await waitFor(() => expect(router.state.location.pathname).toBe("/system"));
  });

  test("leaving Offer without unsaved edits does not ask", async () => {
    const { router } = renderAt("/offer");
    const user = userEvent.setup();

    await screen.findByRole("button", { name: "Web design" });
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", {
        name: "System",
      }),
    );

    await waitFor(() => expect(router.state.location.pathname).toBe("/system"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
