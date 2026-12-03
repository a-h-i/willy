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
};

function fakeClient(services: unknown[] = [SERVICE]) {
  return {
    services: { $get: mock(async () => reply(200, services)) },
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
