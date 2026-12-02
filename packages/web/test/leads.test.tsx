import { beforeEach, describe, expect, mock, test } from "bun:test";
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
import { StatusChangeProvider } from "../src/leads/status-change";
import { LeadsScreen } from "../src/routes/leads";
import { reply } from "./helpers";

const ASOF = "2026-11-25T12:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

let n = 0;
const card = (overrides: Record<string, unknown> = {}) => {
  n += 1;
  return {
    companyId: `6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a${String(n).padStart(2, "0")}`,
    name: `Loman Logistics ${n}`,
    domain: `loman${n}.example`,
    status: "ready",
    statusReason: null,
    statusAt: ago(2),
    probablyCold: false,
    score: 74,
    topService: { slug: "devops", name: "DevOps", fitScore: 86 },
    breakdown: [
      { name: "fit", value: 0.9, reason: "devops fit 90" },
      { name: "source", value: 0.5, reason: "YC directory 0.5" },
    ],
    why: { text: "Runs Kubernetes on AWS.", uncited: false, label: "s2", key: "hosting:aws" },
    pitched: [],
    latestEntry: null,
    ...overrides,
  };
};

const summary = (overrides: Record<string, unknown> = {}) => ({
  asOf: ASOF,
  ready: 0,
  newlyReady: 0,
  contacted: 0,
  inTalks: 0,
  older: 0,
  fitting: 0,
  rejections: { below_cutoff: 0, llm_disqualified: 0, no_service_passes: 0 },
  disqualified: 0,
  hidden: 0,
  ...overrides,
});

type Page = { items: unknown[]; nextCursor: string | null };
type Pages = Record<string, Page[] | ((query: Record<string, string>) => Page)>;

const page = (items: unknown[], nextCursor: string | null = null): Page => ({ items, nextCursor });

function fakeLeads(pages: Pages, sum: Record<string, unknown> | (() => unknown) = summary()) {
  const list = (kind: string) =>
    mock(async ({ query }: { query: Record<string, string> }) => {
      const source = pages[kind] ?? [page([])];
      if (typeof source === "function") return reply(200, source(query));
      const index = query.cursor ? Number(query.cursor) : 0;
      return reply(200, source[index] ?? page([]));
    });
  return {
    leads: {
      ready: { $get: list("ready") },
      contacted: { $get: list("contacted") },
      "in-talks": { $get: list("inTalks") },
      older: { $get: list("older") },
      summary: { $get: mock(async () => reply(200, typeof sum === "function" ? sum() : sum)) },
    },
  };
}

function renderLeads(fake: object) {
  const root = createRootRoute({ component: LeadsScreen });
  const detail = createRoute({
    getParentRoute: () => root,
    path: "/leads/$id",
    validateSearch: (s: Record<string, unknown>) => ({
      cite: typeof s.cite === "string" ? s.cite : undefined,
    }),
  });
  const router = createRouter({
    routeTree: root.addChildren([detail]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>
        <StatusChangeProvider>
          <RouterProvider router={router} />
        </StatusChangeProvider>
      </ClientProvider>
    </QueryClientProvider>,
  );
}

const pageStatus = () => document.querySelector<HTMLElement>('p[role="status"]');

const statusText = (text: string) => waitFor(() => expect(pageStatus()?.textContent).toBe(text));

const queriesOf = (fn: unknown) =>
  (fn as { mock: { calls: { query: Record<string, string> }[][] } }).mock.calls.map(
    (c) => c[0]?.query ?? {},
  );

beforeEach(() => localStorage.clear());

describe("leads page", () => {
  test("ready rows show rank, name, domain, the service with its fit score and the cited why with its label", async () => {
    const lead = card({ name: "Taxfix", domain: "taxfix.example" });
    renderLeads(fakeLeads({ ready: [page([lead])] }, summary({ ready: 1 })));
    const row = (await screen.findByText("Taxfix")).closest("article") as HTMLElement;
    expect(within(row).getByText("1")).toBeTruthy();
    expect(within(row).getByText("taxfix.example")).toBeTruthy();
    expect(within(row).getByText("DevOps")).toBeTruthy();
    expect(within(row).getByText("86")).toBeTruthy();
    expect(within(row).getByText("Runs Kubernetes on AWS.")).toBeTruthy();
    const cite = within(row).getByRole("link", { name: "[s2]" });
    expect(cite.getAttribute("href")).toContain("cite=hosting%3Aaws");
  });

  test("the score button lists the factors with their reasons", async () => {
    renderLeads(fakeLeads({ ready: [page([card()])] }, summary({ ready: 1 })));
    await userEvent.click(await screen.findByRole("button", { name: /score/i }));
    expect(await screen.findByText("devops fit 90", { exact: false })).toBeTruthy();
    expect(screen.getByText("YC directory 0.5", { exact: false })).toBeTruthy();
  });

  test('rows that became ready after the stored time are marked new and the header says "5 ready · 2 new since you looked"', async () => {
    localStorage.setItem("willy.leads.lookedAt", ago(1));
    const fresh = card({ name: "Fresh Ltd", statusAt: ago(0.5) });
    const stale = card({ name: "Stale Ltd", statusAt: ago(3) });
    renderLeads(fakeLeads({ ready: [page([fresh, stale])] }, summary({ ready: 5, newlyReady: 2 })));
    await statusText("5 ready · 2 new since you looked");
    const freshRow = screen.getByText("Fresh Ltd").closest("article") as HTMLElement;
    const staleRow = screen.getByText("Stale Ltd").closest("article") as HTMLElement;
    expect(within(freshRow).getByText("new")).toBeTruthy();
    expect(within(staleRow).queryByText("new")).toBeNull();
  });

  test("with no stored time nothing is marked new", async () => {
    const fake = fakeLeads({ ready: [page([card({ name: "Fresh Ltd" })])] }, summary({ ready: 5 }));
    renderLeads(fake);
    await statusText("5 ready");
    expect(screen.queryByText("new")).toBeNull();
    const calls = queriesOf(fake.leads.summary.$get);
    expect(calls.every((q) => q.since === undefined)).toBe(true);
  });

  test("leaving the page stores the summary's asOf", async () => {
    const { unmount } = renderLeads(fakeLeads({}, summary({ ready: 0 })));
    await statusText("0 ready");
    expect(localStorage.getItem("willy.leads.lookedAt")).toBeNull();
    unmount();
    expect(localStorage.getItem("willy.leads.lookedAt")).toBe(ASOF);
  });

  test("hiding the tab stores the summary's asOf", async () => {
    renderLeads(fakeLeads({}, summary()));
    await statusText("0 ready");
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    try {
      document.dispatchEvent(new Event("visibilitychange"));
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    expect(localStorage.getItem("willy.leads.lookedAt")).toBe(ASOF);
  });

  test("contacted and in-talks cards show the pitched services and the days in state; a probably-cold card shows the flag instead of the days", async () => {
    const contacted = card({
      name: "Altilia",
      status: "contacted",
      statusAt: ago(8),
      pitched: ["DevOps", "Data sovereignty"],
      latestEntry: null,
    });
    const cold = card({
      name: "Doist",
      status: "replied",
      statusAt: ago(23),
      probablyCold: true,
      pitched: ["DevOps"],
      latestEntry: null,
    });
    renderLeads(fakeLeads({ contacted: [page([contacted])], inTalks: [page([cold])] }, summary()));
    const a = (await screen.findByText("Altilia")).closest("article") as HTMLElement;
    expect(within(a).getByText("DevOps, Data sovereignty")).toBeTruthy();
    expect(within(a).getByText("8 days in contacted")).toBeTruthy();
    const d = screen.getByText("Doist").closest("article") as HTMLElement;
    expect(within(d).getByText("probably cold")).toBeTruthy();
    expect(within(d).queryByText(/days in/)).toBeNull();
  });

  test("in-talks cards carry their status chip and contacted cards do not", async () => {
    const talking = card({ name: "Pitch", status: "talking", statusAt: ago(6) });
    const contacted = card({ name: "Altilia", status: "contacted", statusAt: ago(1) });
    renderLeads(fakeLeads({ inTalks: [page([talking])], contacted: [page([contacted])] }));
    const t = (await screen.findByText("Pitch")).closest("article") as HTMLElement;
    expect(within(t).getByText("talking")).toBeTruthy();
    const c = screen.getByText("Altilia").closest("article") as HTMLElement;
    expect(within(c).queryByRole("button", { name: /change status/i })).toBeNull();
    expect(within(c).getByRole("button", { name: /more actions/i })).toBeTruthy();
  });

  test("a card that changed state today says so instead of 0 days", async () => {
    const contacted = card({ name: "Altilia", status: "contacted", statusAt: ago(0) });
    renderLeads(fakeLeads({ contacted: [page([contacted])] }));
    const c = (await screen.findByText("Altilia")).closest("article") as HTMLElement;
    expect(within(c).getByText("contacted today")).toBeTruthy();
  });

  test("Load more appends a column's next page using its cursor and hides on the last page", async () => {
    const first = card({ name: "First Ltd" });
    const second = card({ name: "Second Ltd" });
    const fake = fakeLeads({ ready: [page([first], "1"), page([second])] }, summary({ ready: 2 }));
    renderLeads(fake);
    await screen.findByText("First Ltd");
    await userEvent.click(screen.getByRole("button", { name: "Load more ready leads" }));
    expect(await screen.findByText("Second Ltd")).toBeTruthy();
    expect(screen.getByText("First Ltd")).toBeTruthy();
    expect(queriesOf(fake.leads.ready.$get).at(-1)?.cursor).toBe("1");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Load more ready leads" })).toBeNull(),
    );
  });

  test("older lists closed leads with when they closed; turning on a toggle refetches with include", async () => {
    const lost = card({ name: "Typeform", status: "lost", statusAt: ago(21) });
    const cold = card({ name: "Lokalise", status: "cold", statusAt: ago(60) });
    const rejected = card({ name: "Rejected Ltd", status: "new", statusAt: ago(1) });
    const fake = fakeLeads({
      older: (query) =>
        page(query.include?.includes("rejections") ? [lost, cold, rejected] : [lost, cold]),
    });
    renderLeads(fake);
    const row = (await screen.findByText("Typeform")).closest("a") as HTMLElement;
    expect(within(row).getByText("lost 3 weeks ago")).toBeTruthy();
    const coldRow = screen.getByText("Lokalise").closest("a") as HTMLElement;
    expect(within(coldRow).getByText("cold for 2 months")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Show willy's rejections" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(toggle);
    expect(await screen.findByText("Rejected Ltd")).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("rejections");
    await userEvent.click(screen.getByRole("button", { name: "Show disqualified" }));
    await waitFor(() =>
      expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("rejections,disqualified"),
    );
  });

  test("typing in search queries every list and the summary with q", async () => {
    const fake = fakeLeads({});
    renderLeads(fake);
    await statusText("0 ready");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "hetzner");
    const sent = (fn: unknown) => queriesOf(fn).some((q) => q.q === "hetzner");
    await waitFor(() => {
      expect(sent(fake.leads.ready.$get)).toBe(true);
      expect(sent(fake.leads.contacted.$get)).toBe(true);
      expect(sent(fake.leads["in-talks"].$get)).toBe(true);
      expect(sent(fake.leads.older.$get)).toBe(true);
      expect(sent(fake.leads.summary.$get)).toBe(true);
    });
    expect(queriesOf(fake.leads.ready.$get).some((q) => q.q === "h")).toBe(false);
  });

  test("no results shows the search empty state and Clear search empties the field", async () => {
    renderLeads(fakeLeads({}));
    await statusText("0 ready");
    const box = screen.getByRole("searchbox", { name: "Search leads" }) as HTMLInputElement;
    await userEvent.type(box, "hetzner");
    expect(await screen.findByRole("heading", { name: 'No leads match "hetzner".' })).toBeTruthy();
    expect(screen.getByText("Search covers names and domains.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(box.value).toBe("");
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: 'No leads match "hetzner".' })).toBeNull(),
    );
  });

  test('a search matching only a do-not-contact lead offers "1 more in hidden leads — show", and pressing it lists the lead in Older', async () => {
    const hidden = card({ name: "Hidden Ltd", status: "do_not_contact", statusAt: ago(5) });
    const fake = fakeLeads(
      { older: (query) => page(query.include?.includes("disqualified") ? [hidden] : []) },
      summary({ hidden: 1 }),
    );
    renderLeads(fake);
    await statusText("0 ready");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "hidden");
    await statusText('No leads match "hidden".');
    const show = await screen.findByRole("button", { name: "1 more in hidden leads — show" });
    await userEvent.click(show);
    expect(await screen.findByText("Hidden Ltd")).toBeTruthy();
    expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe(
      "rejections,disqualified,fitting",
    );
    expect(screen.queryByRole("button", { name: /more in hidden leads/ })).toBeNull();
  });

  test("a new search keeps the Older toggles and drops only the hidden-leads include", async () => {
    const hidden = card({ name: "Hidden Ltd", status: "do_not_contact", statusAt: ago(5) });
    const fake = fakeLeads({ older: () => page([hidden]) }, summary({ hidden: 1 }));
    renderLeads(fake);
    await statusText("0 ready");
    await userEvent.click(screen.getByRole("button", { name: "Show disqualified" }));
    const box = screen.getByRole("searchbox", { name: "Search leads" });
    await userEvent.type(box, "hidden");
    await userEvent.click(await screen.findByRole("button", { name: /more in hidden leads/ }));
    await waitFor(() =>
      expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe(
        "rejections,disqualified,fitting",
      ),
    );
    await userEvent.type(box, "x");
    await waitFor(() => expect(queriesOf(fake.leads.older.$get).at(-1)?.q).toBe("hiddenx"));
    expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("rejections,disqualified");
    expect(
      screen.getByRole("button", { name: "Show disqualified" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  test("turning a toggle off drops the hidden-leads include and the offer returns", async () => {
    const hidden = card({ name: "Hidden Ltd", status: "do_not_contact", statusAt: ago(5) });
    const fake = fakeLeads(
      { older: (query) => page(query.include?.includes("fitting") ? [hidden] : []) },
      summary({ hidden: 2 }),
    );
    renderLeads(fake);
    await statusText("0 ready");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "acme");
    await statusText('No leads match "acme".');
    await userEvent.click(await screen.findByRole("button", { name: /more in hidden leads/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Show disqualified" }));
    await waitFor(() =>
      expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("rejections"),
    );
  });

  test("the no-results state does not show for a new search while it loads", async () => {
    const fake = fakeLeads({});
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.leads.ready.$get = mock(async ({ query }: { query: Record<string, string> }) => {
      if (query.q === "zzy") await held;
      return reply(200, page(query.q === "zzy" ? [card({ name: "Zzyzx Ltd" })] : []));
    });
    renderLeads(fake);
    await statusText("0 ready");
    const box = screen.getByRole("searchbox", { name: "Search leads" });
    await userEvent.type(box, "zz");
    await statusText('No leads match "zz".');
    await userEvent.type(box, "y");
    await waitFor(() => expect(queriesOf(fake.leads.ready.$get).at(-1)?.q).toBe("zzy"));
    expect(screen.queryByText('No leads match "zzy".')).toBeNull();
    release();
    expect(await screen.findByText("Zzyzx Ltd")).toBeTruthy();
  });

  test("one status region keeps announcing across the no-results state", async () => {
    renderLeads(fakeLeads({}, summary({ ready: 3 })));
    await waitFor(() => expect(pageStatus()?.textContent).toBe("3 ready"));
    const status = pageStatus() as HTMLElement;
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "hetzner");
    await waitFor(() => expect(status.textContent).toBe('No leads match "hetzner".'));
    expect(document.querySelectorAll('p[role="status"]')).toHaveLength(1);
    expect(status.isConnected).toBe(true);
  });

  test("the summary is asked for the stored time", async () => {
    const since = ago(1);
    localStorage.setItem("willy.leads.lookedAt", since);
    const fake = fakeLeads({}, summary({ ready: 1, newlyReady: 1 }));
    renderLeads(fake);
    await statusText("1 ready · 1 new since you looked");
    expect(queriesOf(fake.leads.summary.$get)[0]?.since).toBe(since);
  });

  test("an empty Ready shows the nod and how many companies willy is still fitting", async () => {
    renderLeads(fakeLeads({}, summary({ fitting: 42 })));
    expect(await screen.findByText("No leads today. Even Willy took Sundays off.")).toBeTruthy();
    expect(screen.getByText("willy is still fitting 42 companies.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open System" })).toBeTruthy();
  });

  test("empty In talks and Older columns show their copy", async () => {
    renderLeads(fakeLeads({}));
    expect(await screen.findByText("Nobody's talking yet. Keep your shoes shined.")).toBeTruthy();
    expect(screen.getByText("Nothing closed yet.")).toBeTruthy();
  });
});
