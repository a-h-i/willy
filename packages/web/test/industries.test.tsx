import { describe, expect, mock, test } from "bun:test";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { IndustryAnchorView } from "@willy/shared";
import { routeTree } from "../src/router";
import { IndustriesSection } from "../src/settings/industries/industries-section";
import { renderWithClient, reply, signedIn } from "./helpers";

const SAAS_ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const LOGISTICS_ID = "0a7e4c2d-5b1f-4c3a-8d9e-2f6b1c0a9e22";

const anchor = (over: Partial<IndustryAnchorView> = {}): IndustryAnchorView => ({
  id: SAAS_ID,
  key: "saas",
  label: "SaaS",
  description: "Subscription software sold to businesses",
  archivedAt: null,
  companies: 12,
  ...over,
});

const archivedAnchor = anchor({
  id: LOGISTICS_ID,
  key: "logistics",
  label: "Logistics",
  description: "Freight, warehousing and delivery",
  archivedAt: "2026-12-01T09:30:00.000Z",
  companies: 0,
});

function fakeClient(list: IndustryAnchorView[] = [anchor(), archivedAnchor]) {
  let rows = list;
  const swap = (id: string, over: Partial<IndustryAnchorView>) => {
    rows = rows.map((r) => (r.id === id ? { ...r, ...over } : r));
    return rows.find((r) => r.id === id);
  };
  return {
    industries: {
      $get: mock(async () => reply(200, rows)),
      status: { $get: mock(async () => reply(200, { queuedEmbeds: 0, offeredBy: 1 })) },
      $post: mock(async ({ json }: { json: { label: string; description: string } }) => {
        const created = anchor({ id: "c0de", key: "fintech", companies: 0, ...json });
        rows = [...rows, created];
        return reply(201, created);
      }),
      ":id": {
        $put: mock(
          async ({
            param,
            json,
          }: {
            param: { id: string };
            json: { label: string; description: string };
          }) => reply(200, swap(param.id, json)),
        ),
        archive: {
          $post: mock(async ({ param }: { param: { id: string } }) =>
            reply(200, swap(param.id, { archivedAt: "2026-12-03T08:00:00.000Z", companies: 0 })),
          ),
        },
        unarchive: {
          $post: mock(async ({ param }: { param: { id: string } }) =>
            reply(200, swap(param.id, { archivedAt: null })),
          ),
        },
      },
    },
  };
}

const live = () => screen.getByRole("list", { name: "Industries" });
const archived = () => screen.getByRole("list", { name: "Archived industries" });

describe("settings industries", () => {
  test("says embedding jobs wait when no active worker offers embedding", async () => {
    const fake = fakeClient();
    fake.industries.status.$get = mock(async () => reply(200, { queuedEmbeds: 4, offeredBy: 0 }));
    renderWithClient(<IndustriesSection />, fake);

    expect(
      await screen.findByText(
        "4 embedding jobs waiting — no active worker offers embedding, so no company is tagged",
      ),
    ).toBeTruthy();
  });

  test("says nothing about embedding while a worker offers it", async () => {
    const fake = fakeClient();
    fake.industries.status.$get = mock(async () => reply(200, { queuedEmbeds: 4, offeredBy: 1 }));
    renderWithClient(<IndustriesSection />, fake);

    await screen.findByRole("list", { name: "Industries" });
    await waitFor(() => expect(fake.industries.status.$get).toHaveBeenCalled());
    expect(screen.getByRole("status", { name: "Embedding status" }).textContent).toBe("");
  });

  test("the list shows each anchor with its key and company count", async () => {
    renderWithClient(<IndustriesSection />, fakeClient());

    const row = (
      await within(await screen.findByRole("list", { name: "Industries" })).findByText("SaaS")
    ).closest("li") as HTMLElement;
    expect(within(row).getByText("Subscription software sold to businesses")).toBeTruthy();
    expect(within(row).getByText("saas")).toBeTruthy();
    expect(within(row).getByText("12 companies")).toBeTruthy();
  });

  test("adding an anchor validates the label length before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<IndustriesSection />, fake);
    const user = userEvent.setup();
    await screen.findByRole("list", { name: "Industries" });

    await user.type(screen.getByLabelText("Label"), "x".repeat(61));
    await user.type(screen.getByLabelText("Description"), "Money software");
    const label = screen.getByLabelText("Label");
    await waitFor(() => expect(label.getAttribute("aria-invalid")).toBe("true"));
    await user.click(screen.getByRole("button", { name: "Add industry" }));
    expect(fake.industries.$post).not.toHaveBeenCalled();

    await user.clear(label);
    await user.type(label, "Fintech");
    await waitFor(() => expect(label.getAttribute("aria-invalid")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Add industry" }));
    await waitFor(() => expect(fake.industries.$post).toHaveBeenCalledTimes(1));
    expect(fake.industries.$post).toHaveBeenCalledWith({
      json: { label: "Fintech", description: "Money software" },
    });
    expect(await within(live()).findByText("Fintech")).toBeTruthy();
  });

  test("a count of one reads 1 company", async () => {
    renderWithClient(<IndustriesSection />, fakeClient([anchor({ companies: 1 })]));
    expect(await screen.findByText("1 company")).toBeTruthy();
  });

  test("an API 400 shows under its field", async () => {
    const fake = fakeClient();
    fake.industries.$post.mockImplementation(async () =>
      reply(400, {
        error: "invalid_request",
        issues: [{ path: ["label"], message: "Label is already in use" }],
      }),
    );
    renderWithClient(<IndustriesSection />, fake);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Label"), "Fintech");
    await user.type(screen.getByLabelText("Description"), "Money software");
    await user.click(screen.getByRole("button", { name: "Add industry" }));

    const label = screen.getByLabelText("Label");
    await waitFor(() => expect(label.getAttribute("aria-invalid")).toBe("true"));
    const described = (label.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent)
      .join(" ");
    expect(described).toContain("Label is already in use");
  });

  test("the form says the shared messages", async () => {
    renderWithClient(<IndustriesSection />, fakeClient());
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Label"), "x".repeat(61));
    expect(await screen.findByText("Label must be at most 60 characters")).toBeTruthy();
  });

  test("editing keeps the key read-only", async () => {
    const fake = fakeClient();
    renderWithClient(<IndustriesSection />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit SaaS" }));
    const form = screen.getByRole("form", { name: "Edit SaaS" });
    expect(within(form).queryByLabelText("Key")).toBeNull();
    expect(within(form).getByText("saas")).toBeTruthy();
    await user.clear(within(form).getByLabelText("Label"));
    await user.type(within(form).getByLabelText("Label"), "Software");
    await user.click(within(form).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.industries[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.industries[":id"].$put).toHaveBeenCalledWith({
      param: { id: SAAS_ID },
      json: { label: "Software", description: "Subscription software sold to businesses" },
    });
    expect(await within(live()).findByText("Software")).toBeTruthy();
  });

  test("archive moves the anchor to the archived group and un-archive back", async () => {
    const fake = fakeClient();
    renderWithClient(<IndustriesSection />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Archive SaaS" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Archive industry" }),
    );
    await waitFor(() => expect(within(archived()).getByText("SaaS")).toBeTruthy());
    expect(screen.queryByRole("list", { name: "Industries" })).toBeNull();

    await user.click(within(archived()).getByRole("button", { name: "Un-archive SaaS" }));
    await waitFor(() => expect(within(live()).getByText("SaaS")).toBeTruthy());
    expect(fake.industries[":id"].unarchive.$post).toHaveBeenCalledWith({ param: { id: SAAS_ID } });
    expect(within(archived()).queryByText("SaaS")).toBeNull();
  });

  test("a refused archive lists the rules naming the anchor", async () => {
    const fake = fakeClient();
    fake.industries[":id"].archive.$post.mockImplementation(async () =>
      reply(409, {
        error: "anchor_in_use",
        rules: [
          { service: "ops-audit", rule: "industry:saas" },
          { service: "web-design", rule: "industry:saas" },
        ],
      }),
    );
    renderWithClient(<IndustriesSection />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Archive SaaS" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Archive industry" }),
    );

    const alert = (await screen.findByText(/named by these service rules/)).closest(
      '[role="alert"]',
    ) as HTMLElement;
    expect(alert.textContent).toContain("SaaS");
    expect(within(alert).getByText("ops-audit: industry:saas")).toBeTruthy();
    expect(within(alert).getByText("web-design: industry:saas")).toBeTruthy();
    expect(within(live()).getByText("SaaS")).toBeTruthy();
  });

  test("an unsaved edit reports itself and clears once saved", async () => {
    const onUnsavedChange = mock((_: boolean) => {});
    renderWithClient(<IndustriesSection onUnsavedChange={onUnsavedChange} />, fakeClient());
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Label"), "Fin");
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(true));
    await user.clear(screen.getByLabelText("Label"));
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(false));
  });

  test("leaving Settings with an unsaved industry asks first", async () => {
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/settings?section=industries"] }),
    });
    renderWithClient(<RouterProvider router={router} />, signedIn(fakeClient()));
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Label"), "Fin");
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", {
        name: "System",
      }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    expect(router.state.location.pathname).toBe("/settings");
    await user.click(within(dialog).getByRole("button", { name: "Stay" }));
    expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe("Fin");
  });
});
