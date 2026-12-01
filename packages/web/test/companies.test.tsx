import { describe, expect, mock, spyOn, test } from "bun:test";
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
import { CompaniesScreen } from "../src/routes/companies";
import { CompanyView } from "../src/routes/company";
import { renderWithClient, reply } from "./helpers";

const ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const SOURCE_ID = "0b1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a22";

/** Renders the list inside a router so its links resolve. */
async function renderList(fake: object) {
  const root = createRootRoute({ component: CompaniesScreen });
  const detail = createRoute({ getParentRoute: () => root, path: "/companies/$id" });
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

const row = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  domain: "acme.io",
  name: "Acme",
  sources: ["YC directory", "HN"],
  signalCount: 3,
  lastEnrichedAt: null,
  ...overrides,
});

function fakeList(pages: unknown[]) {
  let call = 0;
  return {
    sources: {
      $get: mock(async () => reply(200, [{ id: SOURCE_ID, name: "YC directory" }])),
    },
    companies: {
      $get: mock(async () => reply(200, pages[Math.min(call++, pages.length - 1)])),
    },
  };
}

describe("companies list", () => {
  test("shows the empty state", async () => {
    await renderList(fakeList([{ items: [], nextCursor: null }]));
    expect(await screen.findByText(/No companies yet/)).toBeTruthy();
  });

  test("renders rows with sources, signals and enrichment state", async () => {
    await renderList(fakeList([{ items: [row()], nextCursor: null }]));
    const link = await screen.findByRole("link", { name: "acme.io" });
    expect(link.getAttribute("href")).toBe(`/companies/${ID}`);
    const cells = within(link.closest("tr") as HTMLElement).getAllByRole("cell");
    expect(cells.map((c) => c.textContent)).toEqual([
      "acme.io",
      "Acme",
      "YC directory, HN",
      "3",
      "not yet",
    ]);
  });

  test("list filters by signal type", async () => {
    const fake = fakeList([{ items: [row()], nextCursor: null }]);
    await renderList(fake);
    const user = userEvent.setup();
    await screen.findByRole("link", { name: "acme.io" });

    await user.selectOptions(screen.getByLabelText("Signal type"), "Hosting");

    await waitFor(() =>
      expect(fake.companies.$get).toHaveBeenLastCalledWith({ query: { signalType: "hosting" } }),
    );
  });

  test("filters by source and debounced search", async () => {
    const fake = fakeList([{ items: [row()], nextCursor: null }]);
    await renderList(fake);
    const user = userEvent.setup();
    await screen.findByRole("link", { name: "acme.io" });

    await user.selectOptions(await screen.findByLabelText("Source"), "YC directory");
    await user.type(screen.getByLabelText("Search"), "acme");

    await waitFor(() =>
      expect(fake.companies.$get).toHaveBeenLastCalledWith({
        query: { source: SOURCE_ID, q: "acme" },
      }),
    );
  });

  test("Load more appends the next page", async () => {
    const fake = fakeList([
      { items: [row()], nextCursor: "c1" },
      { items: [row({ id: SOURCE_ID, domain: "beta.io", name: "Beta" })], nextCursor: null },
    ]);
    await renderList(fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Load more" }));

    expect(await screen.findByRole("link", { name: "beta.io" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "acme.io" })).toBeTruthy();
    expect(fake.companies.$get).toHaveBeenLastCalledWith({ query: { cursor: "c1" } });
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });
});

const NOW = new Date().toISOString();
const detail = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  domain: "acme.io",
  name: "Acme",
  firstSeenAt: NOW,
  lastSeenAt: NOW,
  lastEnrichedAt: null,
  sources: [
    {
      name: "YC directory",
      sourceUrl: "https://yc.example/acme",
      facts: {
        teamSize: 12,
        tags: ["b2b", "saas"],
        isHiring: true,
        extra: { vertical: "Fintech" },
      },
    },
  ],
  signals: [
    {
      step: "dns",
      signals: [
        {
          type: "mx_provider",
          step: "dns",
          url: "https://dns.example/mx",
          observedAt: NOW,
          strength: "strong",
          value: { provider: "Google" },
        },
      ],
    },
    {
      step: "http",
      signals: [
        {
          type: "hosting",
          step: "http",
          url: "https://acme.io",
          observedAt: NOW,
          strength: "medium",
          evidence: "x-vercel-id: fra1::abcde-1",
          value: { provider: "Vercel" },
        },
        {
          type: "robots_disallowed",
          step: "http",
          url: "javascript:alert(1)",
          observedAt: NOW,
          strength: "weak",
          value: { path: "/admin" },
        },
      ],
    },
    { step: "jobs", signals: [] },
  ],
  pages: [{ url: "https://acme.io/security", kind: "security", fetchedAt: NOW, chars: 2048 }],
  ...overrides,
});

function fakeDetail(get: () => ReturnType<typeof reply>) {
  return {
    companies: {
      ":id": {
        $get: mock(async () => get()),
        enrich: { $post: mock(async () => reply(202, { queued: true })) },
      },
    },
  };
}

describe("company detail", () => {
  test("detail groups signals by step and links each", async () => {
    renderWithClient(
      <CompanyView id={ID} />,
      fakeDetail(() => reply(200, detail())),
    );

    const domain = await screen.findByRole("link", { name: "acme.io" });
    expect(domain.getAttribute("href")).toBe("https://acme.io");
    expect(domain.getAttribute("rel")).toBe("noopener noreferrer");
    expect(domain.getAttribute("target")).toBe("_blank");

    const http = screen.getByRole("region", { name: "http signals" });
    expect(within(http).getByText("Vercel")).toBeTruthy();
    expect(within(http).getByText("x-vercel-id: fra1::abcde-1")).toBeTruthy();
    expect(within(http).getByText("medium")).toBeTruthy();
    const link = within(http).getByRole("link", {
      name: "evidence for Hosting: Vercel",
    });
    expect(link.getAttribute("href")).toBe("https://acme.io");
    expect(within(http).getByText("javascript:alert(1)").closest("a")).toBeNull();

    expect(
      within(screen.getByRole("region", { name: "dns signals" })).getByText("Google"),
    ).toBeTruthy();
    expect(screen.queryByRole("region", { name: "jobs signals" })).toBeNull();
  });

  test("shows facts per source and pages", async () => {
    renderWithClient(
      <CompanyView id={ID} />,
      fakeDetail(() => reply(200, detail())),
    );

    const source = await screen.findByRole("link", { name: "YC directory" });
    expect(source.getAttribute("href")).toBe("https://yc.example/acme");
    expect(screen.getByText("b2b, saas")).toBeTruthy();
    expect(screen.getByText("Fintech")).toBeTruthy();
    expect(screen.getByText("2.0k chars")).toBeTruthy();
    expect(screen.getByRole("link", { name: "https://acme.io/security" })).toBeTruthy();
  });

  test("renders colliding fact keys and repeated signals without key warnings", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const sig = {
      type: "cdn",
      step: "http",
      url: "https://acme.io",
      observedAt: NOW,
      strength: "weak",
      value: { provider: "Fastly" },
    };
    const body = detail({
      sources: [
        {
          name: "S",
          sourceUrl: "https://s.example",
          facts: { country: "DE", extra: { country: "FR" } },
        },
      ],
      signals: [{ step: "http", signals: [sig, sig] }],
    });
    renderWithClient(
      <CompanyView id={ID} />,
      fakeDetail(() => reply(200, body)),
    );

    expect(await screen.findByText("DE")).toBeTruthy();
    expect(screen.getByText("FR")).toBeTruthy();
    expect(screen.getAllByText("Fastly")).toHaveLength(2);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  test("re-enrich posts and shows queued", async () => {
    const fake = fakeDetail(() => reply(200, detail()));
    renderWithClient(<CompanyView id={ID} />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Re-enrich now" }));

    expect(await screen.findByText("queued")).toBeTruthy();
    expect(fake.companies[":id"].enrich.$post).toHaveBeenCalledWith({ param: { id: ID } });
  });

  test("shows not found on a 404", async () => {
    renderWithClient(
      <CompanyView id={ID} />,
      fakeDetail(() => reply(404, { error: "not found" })),
    );
    expect(await screen.findByText("Company not found")).toBeTruthy();
  });
});
