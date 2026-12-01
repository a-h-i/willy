import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiClient } from "../src/api";
import { ClientProvider } from "../src/client-context";
import { QueueScreen } from "../src/routes/queue";
import { reply } from "./helpers";

const ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const OTHER = "0b1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a22";

async function renderQueue(fake: object) {
  const root = createRootRoute({ component: QueueScreen });
  const detail = createRoute({ getParentRoute: () => root, path: "/leads/$id" });
  const router = createRouter({
    routeTree: root.addChildren([detail]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>
        <RouterProvider router={router} />
      </ClientProvider>
    </QueryClientProvider>,
  );
}

const lead = (overrides: Record<string, unknown> = {}) => ({
  companyId: ID,
  name: "Loman Logistics",
  domain: "loman.example",
  status: "ready",
  statusReason: null,
  score: 82,
  topService: { slug: "devops", name: "DevOps" },
  breakdown: [
    { name: "fit", value: 0.9, reason: "devops fit 90" },
    { name: "source", value: 0.5, reason: "YC directory 0.5" },
  ],
  rationale: { text: "Runs Kubernetes on AWS.", uncited: false },
  region: "europe",
  fitAt: "2026-11-20T10:00:00.000Z",
  ...overrides,
});

const counts = { below_cutoff: 3, llm_disqualified: 1, no_service_passes: 2 };

function fakeQueue(pages: unknown[]) {
  let call = 0;
  return {
    services: { $get: mock(async () => reply(200, [{ slug: "devops", name: "DevOps" }])) },
    leads: {
      $get: mock(async () => reply(200, pages[Math.min(call++, pages.length - 1)])),
      ":companyId": {
        transitions: { $post: mock(async () => reply(201, {})) },
        requalify: {
          $post: mock(async () =>
            reply(200, { queued: 0, skipped: [{ service: "devops", reason: "running" }] }),
          ),
        },
      },
    },
  };
}

describe("queue", () => {
  test("shows rank, top service and expands the breakdown", async () => {
    await renderQueue(
      fakeQueue([
        {
          items: [
            lead(),
            lead({
              companyId: OTHER,
              name: "Wagner",
              rationale: { text: "Small team.", uncited: true },
            }),
          ],
          nextCursor: null,
          counts,
        },
      ]),
    );
    const link = await screen.findByRole("link", { name: "Loman Logistics" });
    const cells = within(link.closest("tr") as HTMLElement).getAllByRole("cell");
    expect(cells[0]?.textContent).toBe("1");
    expect(cells.map((c) => c.textContent)).toContain("DevOps");
    expect(cells.map((c) => c.textContent)).toContain("82");
    const cited = screen.getByText("Runs Kubernetes on AWS.", { selector: "td" });
    expect(within(cited).queryByText("uncited")).toBeNull();
    const uncited = screen.getByText("Small team.", { selector: "td" });
    expect(within(uncited).getByText("uncited")).toBeTruthy();
    expect(screen.queryByText(/YC directory 0.5/)).toBeNull();

    await userEvent
      .setup()
      .click(within(link.closest("tr") as HTMLElement).getByRole("button", { name: "Breakdown" }));

    expect(screen.getByText(/YC directory 0.5/)).toBeTruthy();
    expect(screen.getByText(/devops fit 90/)).toBeTruthy();
  });

  test("breakdown values show at most two decimals", async () => {
    const breakdown = [{ name: "freshness", value: 0.9133333333333333, reason: "seen 3d ago" }];
    await renderQueue(fakeQueue([{ items: [lead({ breakdown })], nextCursor: null, counts }]));
    const link = await screen.findByRole("link", { name: "Loman Logistics" });
    await userEvent
      .setup()
      .click(within(link.closest("tr") as HTMLElement).getByRole("button", { name: "Breakdown" }));
    expect(screen.getByText("freshness").closest("li")?.textContent).toBe(
      "freshness 0.91: seen 3d ago",
    );
  });

  test("the below-cutoff link filters the queue", async () => {
    const fake = fakeQueue([{ items: [lead()], nextCursor: null, counts }]);
    await renderQueue(fake);
    await userEvent.setup().click(await screen.findByRole("button", { name: "3 below cutoff" }));

    await waitFor(() =>
      expect(fake.leads.$get).toHaveBeenLastCalledWith({ query: { reason: "below_cutoff" } }),
    );
    expect(screen.getByRole("button", { name: "1 LLM-disqualified" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "2 no service passes" })).toBeTruthy();
  });

  test("filters by service, region and status", async () => {
    const fake = fakeQueue([{ items: [lead()], nextCursor: null, counts }]);
    await renderQueue(fake);
    const user = userEvent.setup();
    await screen.findByRole("link", { name: "Loman Logistics" });

    await user.selectOptions(await screen.findByLabelText("Service"), "DevOps");
    await user.selectOptions(screen.getByLabelText("Region"), "europe");
    await user.selectOptions(screen.getByLabelText("Status"), "Disqualified");

    await waitFor(() =>
      expect(fake.leads.$get).toHaveBeenLastCalledWith({
        query: { service: "devops", region: "europe", status: "disqualified" },
      }),
    );
  });

  test("the queue lists ready leads", async () => {
    const fake = fakeQueue([{ items: [lead()], nextCursor: null, counts }]);
    await renderQueue(fake);

    expect(await screen.findByRole("link", { name: "Loman Logistics" })).toBeTruthy();
    expect(fake.leads.$get).toHaveBeenCalledWith({ query: {} });
    const status = screen.getByLabelText("Status") as HTMLSelectElement;
    expect(status.selectedOptions[0]?.textContent).toBe("Ready and new");
  });

  test("Not a fit sends a disqualified move with the reason", async () => {
    const fake = fakeQueue([
      { items: [lead()], nextCursor: null, counts },
      { items: [], nextCursor: null, counts },
    ]);
    await renderQueue(fake);
    const user = userEvent.setup();
    await screen.findByRole("link", { name: "Loman Logistics" });

    await user.click(screen.getByRole("button", { name: "Not a fit" }));
    await user.type(screen.getByLabelText("Reason"), "too small");
    await user.click(screen.getByRole("button", { name: "Confirm not a fit" }));

    await waitFor(() =>
      expect(fake.leads[":companyId"].transitions.$post).toHaveBeenCalledWith({
        param: { companyId: ID },
        json: { to: "disqualified", reason: "too small" },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("link", { name: "Loman Logistics" })).toBeNull());
  });

  test("re-qualify reports the services that were skipped in words", async () => {
    const fake = fakeQueue([{ items: [lead()], nextCursor: null, counts }]);
    await renderQueue(fake);
    await screen.findByRole("link", { name: "Loman Logistics" });

    await userEvent.setup().click(screen.getByRole("button", { name: "Re-qualify" }));

    expect(fake.leads[":companyId"].requalify.$post).toHaveBeenCalledWith({
      param: { companyId: ID },
      json: {},
    });
    expect(await screen.findByText(/devops: already being qualified/)).toBeTruthy();
  });

  test("re-qualify on a lead that cannot be re-qualified says so", async () => {
    const fake = fakeQueue([{ items: [lead()], nextCursor: null, counts }]);
    fake.leads[":companyId"].requalify.$post = mock(async () =>
      reply(409, { error: "do_not_contact" }),
    );
    await renderQueue(fake);
    await screen.findByRole("link", { name: "Loman Logistics" });

    await userEvent.setup().click(screen.getByRole("button", { name: "Re-qualify" }));

    expect(await screen.findByText(/cannot be re-qualified/)).toBeTruthy();
  });
});
