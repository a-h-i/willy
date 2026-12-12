import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Me } from "@willy/shared";
import type { ApiClient } from "../src/api";
import { AuthGate } from "../src/auth/auth-gate";
import { AuthProvider } from "../src/auth/use-auth";
import { ClientProvider } from "../src/client-context";
import { BoardLink } from "../src/leads/board-link";
import { StatusChangeProvider } from "../src/leads/status-change";
import { LeadsScreen, parseLeadsSearch } from "../src/routes/leads";
import { authStatus, OTHER_USER, reply, TEST_USER, withAuth } from "./helpers";

const ASOF = "2026-11-25T12:00:00.000Z";
const DAY = 86_400_000;
const OTHER_ID = OTHER_USER.id;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

let n = 0;
const card = (overrides: Record<string, unknown> = {}) => {
  n += 1;
  return {
    companyId: `6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a${String(n).padStart(2, "0")}`,
    name: `Loman Logistics ${n}`,
    domain: `loman${n}.example`,
    status: "ready",
    statusAt: ago(2),
    readyAt: ago(2),
    lastActivityAt: ago(2),
    prospect: true,
    probablyCold: false,
    pitched: [],
    firstFoundBy: null,
    otherFoundBy: 0,
    latestEntry: null,
    readiness: [],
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
  disqualified: 0,
  hidden: 0,
  ...overrides,
});

type Page = { items: unknown[]; nextCursor: string | null };
type Pages = Record<string, Page[] | ((query: Record<string, string>) => Page)>;

const page = (items: unknown[], nextCursor: string | null = null): Page => ({ items, nextCursor });

const PIPELINES = [
  { id: "7d5c1a90-2b6e-4f3a-8c10-1a2b3c4d5e01", name: "EuropeanRemote" },
  { id: "7d5c1a90-2b6e-4f3a-8c10-1a2b3c4d5e02", name: "HackerNews" },
];
const [ER, HN] = PIPELINES.map((s) => s.id) as [string, string];

const WORKBOOK = "willy-ready-leads-2026-12-03T100000000Z.xlsx";

const workbook = (): Response =>
  new Response(new Uint8Array([80, 75, 3, 4]), {
    status: 200,
    headers: {
      "content-disposition": `attachment; filename="${WORKBOOK}"; filename*=UTF-8''${WORKBOOK}`,
    },
  });

const { createObjectURL, revokeObjectURL } = URL;
const anchorClick = HTMLAnchorElement.prototype.click;

afterEach(() => {
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
  HTMLAnchorElement.prototype.click = anchorClick;
});

/** Catches the files the page saves through a link click, by name. */
function catchDownloads() {
  const saved: string[] = [];
  URL.createObjectURL = mock(() => "blob:workbook");
  URL.revokeObjectURL = mock(() => {});
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    saved.push(this.download);
  };
  return saved;
}

function fakeLeads(pages: Pages, sum: Record<string, unknown> | (() => unknown) = summary()) {
  const lookedAt = mock(async (_arg: { json: { at: string } }, _opts?: unknown) => ({
    ok: true,
    status: 204,
  }));
  const list = (kind: string) =>
    mock(async ({ query }: { query: Record<string, string> }) => {
      const source = pages[kind] ?? [page([])];
      if (typeof source === "function") return reply(200, source(query));
      const index = query.cursor ? Number(query.cursor) : 0;
      return reply(200, source[index] ?? page([]));
    });
  return {
    auth: { "looked-at": { $put: lookedAt } },
    pipelines: { $get: mock(async () => reply(200, PIPELINES)) },
    leads: {
      ready: {
        $get: list("ready"),
        export: { $get: mock(async (_arg: { query: Record<string, string> }) => workbook()) },
      },
      contacted: { $get: list("contacted") },
      "in-talks": { $get: list("inTalks") },
      older: { $get: list("older") },
      summary: { $get: mock(async () => reply(200, typeof sum === "function" ? sum() : sum)) },
    },
  };
}

function renderLeads(
  fake: object,
  {
    user = TEST_USER,
    locked = false,
    url = "/",
  }: { user?: Me; locked?: boolean; url?: string } = {},
) {
  const root = createRootRoute({ component: Outlet });
  const board = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: LeadsScreen,
    validateSearch: parseLeadsSearch,
  });
  const detail = createRoute({
    getParentRoute: () => root,
    path: "/leads/$id",
    component: () => <BoardLink aria-label="Back to the board">back</BoardLink>,
  });
  const router = createRouter({
    routeTree: root.addChildren([board, detail]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>
        <AuthProvider
          user={user}
          attachments
          oidc={null}
          passwordLogin
          signOut={async () => {}}
          locked={locked}
        >
          <StatusChangeProvider>
            <RouterProvider router={router} />
          </StatusChangeProvider>
        </AuthProvider>
      </ClientProvider>
    </QueryClientProvider>,
  );
  return { ...rendered, router };
}

const Back = () => (
  <Link to="/" aria-label="Back to leads">
    back
  </Link>
);

const pageStatus = () => document.querySelector<HTMLElement>('p[role="status"]');

const statusText = (text: string) => waitFor(() => expect(pageStatus()?.textContent).toBe(text));

const queriesOf = (fn: unknown) =>
  (fn as { mock: { calls: { query: Record<string, string> }[][] } }).mock.calls.map(
    (c) => c[0]?.query ?? {},
  );

beforeEach(() => localStorage.clear());

describe("leads page", () => {
  test("ready rows show name, domain and the ways on", async () => {
    const lead = card({ name: "Taxfix", domain: "taxfix.example" });
    renderLeads(fakeLeads({ ready: [page([lead])] }, summary({ ready: 1 })));
    const row = (await screen.findByText("Taxfix")).closest("article") as HTMLElement;
    expect(within(row).getByText("taxfix.example")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Mark contacted" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Disqualify" })).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Open" })).toBeTruthy();
  });

  test('rows that became ready after the user\'s looked-at time are marked new and the header says "5 ready · 2 new since you looked"', async () => {
    const fresh = card({ name: "Fresh Ltd", status: "new", statusAt: ago(14), readyAt: ago(0.5) });
    const stale = card({ name: "Stale Ltd", status: "new", statusAt: ago(0.2), readyAt: ago(3) });
    renderLeads(
      fakeLeads({ ready: [page([fresh, stale])] }, summary({ ready: 5, newlyReady: 2 })),
      { user: { ...TEST_USER, leadsLookedAt: ago(1) } },
    );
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

  test("leaving the page saves the summary's time for the user", async () => {
    const fake = fakeLeads({}, summary({ ready: 0 }));
    const { unmount } = renderLeads(fake);
    await statusText("0 ready");
    expect(fake.auth["looked-at"].$put).not.toHaveBeenCalled();
    unmount();
    expect(fake.auth["looked-at"].$put).toHaveBeenCalledTimes(1);
    expect(fake.auth["looked-at"].$put).toHaveBeenCalledWith(
      { json: { at: ASOF } },
      { init: { keepalive: true } },
    );
  });

  test("hiding the tab saves the summary's time for the user", async () => {
    const fake = fakeLeads({}, summary());
    renderLeads(fake);
    await statusText("0 ready");
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    try {
      document.dispatchEvent(new Event("visibilitychange"));
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    expect(fake.auth["looked-at"].$put).toHaveBeenCalledWith(
      { json: { at: ASOF } },
      { init: { keepalive: true } },
    );
  });

  test("nothing is saved while the session is locked", async () => {
    const fake = fakeLeads({}, summary());
    const { unmount } = renderLeads(fake, { locked: true });
    await statusText("0 ready");
    unmount();
    expect(fake.auth["looked-at"].$put).not.toHaveBeenCalled();
  });

  test("a time left in localStorage is sent once and removed", async () => {
    const legacy = ago(2);
    localStorage.setItem("willy.leads.lookedAt", legacy);
    const fake = fakeLeads({}, summary({ ready: 1, newlyReady: 1 }));
    renderLeads(fake);
    await statusText("1 ready · 1 new since you looked");
    await waitFor(() => expect(localStorage.getItem("willy.leads.lookedAt")).toBeNull());
    expect(fake.auth["looked-at"].$put).toHaveBeenCalledTimes(1);
    expect(fake.auth["looked-at"].$put).toHaveBeenCalledWith(
      { json: { at: legacy } },
      expect.anything(),
    );
  });

  test("a time left in localStorage is kept when the save fails", async () => {
    const legacy = ago(2);
    localStorage.setItem("willy.leads.lookedAt", legacy);
    const fake = fakeLeads({}, summary());
    fake.auth["looked-at"].$put.mockImplementation(async () => ({ ok: false, status: 500 }));
    renderLeads(fake);
    await statusText("0 ready");
    await waitFor(() => expect(fake.auth["looked-at"].$put).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(localStorage.getItem("willy.leads.lookedAt")).toBe(legacy);
  });

  test("a time left in localStorage that the API refuses is removed", async () => {
    localStorage.setItem("willy.leads.lookedAt", ago(2));
    const fake = fakeLeads({}, summary());
    fake.auth["looked-at"].$put.mockImplementation(async () => ({ ok: false, status: 400 }));
    renderLeads(fake);
    await waitFor(() => expect(localStorage.getItem("willy.leads.lookedAt")).toBeNull());
  });

  test("coming back to Leads uses the time saved when it was left", async () => {
    let stored: string | null = null;
    const lead = card({ name: "Altilia", status: "contacted" });
    const fake = fakeLeads({ contacted: [page([lead])] }, summary());
    fake.auth["looked-at"].$put.mockImplementation(async ({ json }) => {
      stored = json.at;
      return { ok: true, status: 204 };
    });
    const statusGet = mock(async () =>
      reply(200, authStatus({ user: { ...TEST_USER, leadsLookedAt: stored } })),
    );
    const client = withAuth(fake, {
      status: { $get: statusGet },
      "looked-at": fake.auth["looked-at"],
    });
    const root = createRootRoute({ component: Outlet });
    const home = createRoute({ getParentRoute: () => root, path: "/", component: LeadsScreen });
    const detail = createRoute({ getParentRoute: () => root, path: "/leads/$id", component: Back });
    const router = createRouter({
      routeTree: root.addChildren([home, detail]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ClientProvider client={client as ApiClient}>
          <AuthGate>
            <StatusChangeProvider>
              <RouterProvider router={router} />
            </StatusChangeProvider>
          </AuthGate>
        </ClientProvider>
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole("link", { name: "Altilia" }));
    await userEvent.click(await screen.findByRole("link", { name: "Back to leads" }));
    await waitFor(() => expect(statusGet).toHaveBeenCalledTimes(2));
    await statusText("0 ready");
    const asked = queriesOf(fake.leads.summary.$get).map((q) => q.since);
    expect(asked[0]).toBeUndefined();
    expect(asked.at(-1)).toBe(ASOF);
  });

  test("a time left in localStorage is ignored when the user already has one", async () => {
    localStorage.setItem("willy.leads.lookedAt", ago(2));
    const fake = fakeLeads({}, summary());
    renderLeads(fake, { user: { ...TEST_USER, leadsLookedAt: ago(1) } });
    await statusText("0 ready");
    expect(fake.auth["looked-at"].$put).not.toHaveBeenCalled();
  });

  test("a time left in localStorage is kept while the session is locked", async () => {
    const legacy = ago(2);
    localStorage.setItem("willy.leads.lookedAt", legacy);
    const fake = fakeLeads({}, summary());
    renderLeads(fake, { locked: true });
    await statusText("0 ready");
    expect(fake.auth["looked-at"].$put).not.toHaveBeenCalled();
    expect(localStorage.getItem("willy.leads.lookedAt")).toBe(legacy);
  });

  test("a card shows its latest entry with the author and age, and you for your own", async () => {
    const mine = card({
      name: "Altilia",
      status: "contacted",
      latestEntry: {
        text: "Sent the intro deck",
        author: { id: TEST_USER.id, name: "Linda Loman" },
        at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      },
    });
    const theirs = card({
      name: "Doist",
      status: "replied",
      latestEntry: {
        text: "<b>Asked for pricing</b>",
        author: { id: OTHER_ID, name: "Biff Loman" },
        at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      },
    });
    renderLeads(fakeLeads({ contacted: [page([mine])], inTalks: [page([theirs])] }));
    const a = (await screen.findByText("Altilia")).closest("article") as HTMLElement;
    expect(within(a).getByText("Sent the intro deck")).toBeTruthy();
    expect(within(a).getByText("you · 2h ago")).toBeTruthy();
    const d = screen.getByText("Doist").closest("article") as HTMLElement;
    expect(within(d).getByText("<b>Asked for pricing</b>")).toBeTruthy();
    expect(within(d).getByText("Biff Loman · 3d ago")).toBeTruthy();
  });

  test("a card keeps the days in state beside its latest entry", async () => {
    const lead = card({
      name: "Altilia",
      status: "contacted",
      statusAt: ago(8),
      latestEntry: {
        text: "Call booked",
        author: { id: OTHER_ID, name: "Biff Loman" },
        at: ago(1),
      },
    });
    renderLeads(fakeLeads({ contacted: [page([lead])] }));
    const a = (await screen.findByText("Altilia")).closest("article") as HTMLElement;
    expect(within(a).getByText("8 days in contacted")).toBeTruthy();
    expect(within(a).getByText("Biff Loman · 1d ago")).toBeTruthy();
  });

  test("the search field says it covers entries", async () => {
    renderLeads(fakeLeads({}));
    expect(await screen.findByPlaceholderText("Search leads, domains and entries")).toBeTruthy();
  });

  test("a card without entries shows no entry line", async () => {
    const lead = card({
      name: "Altilia",
      status: "contacted",
      statusAt: ago(8),
      latestEntry: null,
    });
    renderLeads(fakeLeads({ contacted: [page([lead])] }));
    const a = (await screen.findByText("Altilia")).closest("article") as HTMLElement;
    expect(a.querySelectorAll("p")).toHaveLength(0);
    expect(within(a).getByText("8 days in contacted").parentElement?.children).toHaveLength(1);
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

  test("every card in every column says where the lead was found", async () => {
    const found = (
      name: string,
      status: string,
      firstFoundBy: string | null,
      otherFoundBy: number,
    ) => card({ name, status, statusAt: ago(3), firstFoundBy, otherFoundBy });
    renderLeads(
      fakeLeads({
        ready: [page([found("Alpha", "ready", "EuropeanRemote", 0)])],
        contacted: [page([found("Bravo", "contacted", "EuropeanRemote", 1)])],
        inTalks: [page([found("Charlie", "talking", "HackerNews", 2)])],
        older: [page([found("Delta", "lost", "YC", 3)])],
      }),
    );
    expect(await screen.findByText("Found in EuropeanRemote")).toBeTruthy();
    expect(await screen.findByText("Found in EuropeanRemote + 1 other")).toBeTruthy();
    expect(await screen.findByText("Found in HackerNews + 2 others")).toBeTruthy();
    expect(await screen.findByText("Found in YC + 3 others")).toBeTruthy();
  });

  test("a card no pipeline found says nothing about where it was found", async () => {
    renderLeads(fakeLeads({ ready: [page([card({ name: "Echo" })])] }));
    const echo = (await screen.findByText("Echo")).closest("article") as HTMLElement;
    expect(within(echo).queryByText(/Found in/)).toBeNull();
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
      expect(
        screen.queryByRole("button", { name: "Load more ready leads" })?.textContent,
      ).toBeUndefined(),
    );
  });

  test("older lists closed leads with when they closed; turning on a toggle refetches with include", async () => {
    const lost = card({ name: "Typeform", status: "lost", statusAt: ago(21) });
    const cold = card({ name: "Lokalise", status: "cold", statusAt: ago(60) });
    const dq = card({ name: "Disqualified Ltd", status: "disqualified", statusAt: ago(1) });
    const fake = fakeLeads({
      older: (query) =>
        page(query.include?.includes("disqualified") ? [lost, cold, dq] : [lost, cold]),
    });
    renderLeads(fake);
    const row = (await screen.findByText("Typeform")).closest("a") as HTMLElement;
    expect(within(row).getByText("lost 3 weeks ago")).toBeTruthy();
    const coldRow = screen.getByText("Lokalise").closest("a") as HTMLElement;
    expect(within(coldRow).getByText("cold for 2 months")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Show disqualified" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(toggle);
    expect(await screen.findByText("Disqualified Ltd")).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("disqualified");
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

  test("the no-results state says search covers entries, and Clear search empties the field", async () => {
    renderLeads(fakeLeads({}));
    await statusText("0 ready");
    const box = screen.getByRole("searchbox", { name: "Search leads" }) as HTMLInputElement;
    await userEvent.type(box, "hetzner");
    expect(await screen.findByRole("heading", { name: 'No leads match "hetzner".' })).toBeTruthy();
    expect(screen.getByText("Search covers names, domains and entries.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(box.value).toBe("");
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: 'No leads match "hetzner".' })?.textContent,
      ).toBeUndefined(),
    );
  });

  test('a search matching only a do-not-contact lead offers "1 more in hidden leads — show", and pressing it lists the lead in Older', async () => {
    const hidden = card({ name: "Hidden Ltd", status: "do_not_contact", statusAt: ago(5) });
    const fake = fakeLeads(
      { older: (query) => page(query.include?.includes("disqualified") ? [hidden] : []) },
      summary({ hidden: 1, disqualified: 1 }),
    );
    renderLeads(fake);
    await statusText("0 ready");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "hidden");
    await statusText('No leads match "hidden".');
    const show = await screen.findByRole("button", { name: "1 more in hidden leads — show" });
    await userEvent.click(show);
    expect(await screen.findByText("Hidden Ltd")).toBeTruthy();
    expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("disqualified,fitting");
    expect(screen.queryByRole("button", { name: /more in hidden leads/ })).toBeNull();
  });

  test("a new search keeps the Older toggles", async () => {
    const fake = fakeLeads({}, summary({ hidden: 1, fitting: 3 }));
    renderLeads(fake);
    await statusText("0 ready");
    await userEvent.click(screen.getByRole("button", { name: "Show disqualified" }));
    await userEvent.click(screen.getByRole("button", { name: "Being fitted (3)" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "x");
    await waitFor(() => expect(queriesOf(fake.leads.older.$get).at(-1)?.q).toBe("x"));
    expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("disqualified,fitting");
  });

  test("Being fitted shows the count, lists the leads still being fitted and turns off on its own", async () => {
    const fitting = card({ name: "Fitting Ltd", status: "new" });
    const fake = fakeLeads(
      { older: (query) => page(query.include?.includes("fitting") ? [fitting] : []) },
      summary({ fitting: 2 }),
    );
    renderLeads(fake);
    const toggle = await screen.findByRole("button", { name: "Being fitted (2)" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByText("Fitting Ltd")?.textContent).toBeUndefined();
    await userEvent.click(toggle);
    expect(await screen.findByText("Fitting Ltd")).toBeTruthy();
    expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("fitting");
    expect(
      screen.getByRole("button", { name: "Show disqualified" }).getAttribute("aria-pressed"),
    ).toBe("false");
    await userEvent.click(toggle);
    await waitFor(() => expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBeUndefined());
  });

  test("with Being fitted on, a search offers only the disqualified leads it still hides", async () => {
    const fake = fakeLeads({}, summary({ hidden: 3, fitting: 2, disqualified: 1 }));
    renderLeads(fake);
    await userEvent.click(await screen.findByRole("button", { name: "Being fitted (2)" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "x");
    expect(
      await screen.findByRole("button", { name: "1 more in hidden leads — show" }),
    ).toBeTruthy();
  });

  test("with Being fitted on, a search whose hidden matches are all being fitted offers nothing", async () => {
    const fake = fakeLeads({}, summary({ hidden: 2, fitting: 2 }));
    renderLeads(fake);
    await userEvent.click(await screen.findByRole("button", { name: "Being fitted (2)" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "x");
    await waitFor(() => expect(queriesOf(fake.leads.older.$get).at(-1)?.q).toBe("x"));
    expect(screen.queryByText(/more in hidden leads/)?.textContent).toBeUndefined();
  });

  test("an empty Older list names the leads still being fitted, and show lists them", async () => {
    const fitting = card({ name: "Fitting Ltd", status: "new" });
    const fake = fakeLeads(
      { older: (query) => page(query.include?.includes("fitting") ? [fitting] : []) },
      summary({ fitting: 7 }),
    );
    renderLeads(fake);
    await userEvent.click(
      await screen.findByRole("button", { name: "7 leads are still being fitted — show" }),
    );
    expect(await screen.findByText("Fitting Ltd")).toBeTruthy();
    expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("fitting");
  });

  test("turning Show disqualified off keeps Being fitted on", async () => {
    const fake = fakeLeads({}, summary({ fitting: 1 }));
    renderLeads(fake);
    await userEvent.click(await screen.findByRole("button", { name: "Show disqualified" }));
    await userEvent.click(screen.getByRole("button", { name: "Being fitted (1)" }));
    await userEvent.click(screen.getByRole("button", { name: "Show disqualified" }));
    await waitFor(() => expect(queriesOf(fake.leads.older.$get).at(-1)?.include).toBe("fitting"));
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

  test("the summary is asked for the user's looked-at time", async () => {
    const since = ago(1);
    const fake = fakeLeads({}, summary({ ready: 1, newlyReady: 1 }));
    renderLeads(fake, { user: { ...TEST_USER, leadsLookedAt: since } });
    await statusText("1 ready · 1 new since you looked");
    expect(queriesOf(fake.leads.summary.$get)[0]?.since).toBe(since);
  });

  test("an empty Ready shows the nod", async () => {
    renderLeads(fakeLeads({}));
    expect(await screen.findByText("No leads today. Even Willy took Sundays off.")).toBeTruthy();
    expect(screen.getByText('"A salesman is got to dream, boy."')).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open System" })).toBeNull();
  });

  test("empty Contacted, In talks and Older columns show their copy", async () => {
    renderLeads(fakeLeads({}));
    expect(await screen.findByText("Nobody's talking yet. Keep your shoes shined.")).toBeTruthy();
    expect(screen.getByText("No one contacted yet. The territory's wide open.")).toBeTruthy();
    expect(screen.getByText("Mark a ready lead contacted and it moves here.")).toBeTruthy();
    expect(
      screen.getByText("Nothing closed yet. Every order starts with a knock on the door."),
    ).toBeTruthy();
  });
});

describe("ready found-by filter", () => {
  const openMenu = async () =>
    userEvent.click(await screen.findByRole("button", { name: /^Filter by pipeline/ }));
  const lastReady = (fake: ReturnType<typeof fakeLeads>) => queriesOf(fake.leads.ready.$get).at(-1);

  test("the pipeline menu lists every pipeline and All pipelines, nothing selected", async () => {
    renderLeads(fakeLeads({}));
    await openMenu();
    const items = await screen.findAllByRole("menuitemcheckbox");
    expect(items.map((i) => i.textContent)).toEqual([
      "All pipelines",
      "EuropeanRemote",
      "HackerNews",
    ]);
    expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
  });

  test("choosing pipelines filters Ready and its count, and names them on the button", async () => {
    const fake = fakeLeads({}, summary({ ready: 3 }));
    const { router } = renderLeads(fake);
    await statusText("3 ready");
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "EuropeanRemote" }));
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "HackerNews" }));
    await waitFor(() => expect(lastReady(fake)?.foundBy).toBe(`${ER},${HN}`));
    expect(queriesOf(fake.leads.summary.$get).at(-1)?.foundBy).toBe(`${ER},${HN}`);
    for (const other of [fake.leads.contacted, fake.leads["in-talks"], fake.leads.older]) {
      expect(queriesOf(other.$get).every((q) => q.foundBy === undefined)).toBe(true);
    }
    expect(router.state.location.search).toEqual({ foundBy: [ER, HN] });
    expect(
      await screen.findByRole("button", {
        name: "Filter by pipeline: EuropeanRemote, HackerNews",
        hidden: true,
      }),
    ).toBeTruthy();
  });

  test("All pipelines clears only the pipeline filter", async () => {
    const fake = fakeLeads({});
    const { router } = renderLeads(fake, { url: `/?foundBy=["${ER}"]` });
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "All pipelines" }));
    await waitFor(() => expect(lastReady(fake)?.foundBy).toBeUndefined());
    expect(router.state.location.search).toEqual({});
  });

  test("an empty Ready under a pipeline filter says so and Clear filter clears it", async () => {
    const fake = fakeLeads({});
    renderLeads(fake, { url: `/?foundBy=["${HN}"]` });
    expect(await screen.findByText("No ready leads match the filter.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => expect(lastReady(fake)?.foundBy).toBeUndefined());
  });
});

const fit = (name: string, score: number, disqualified = false) => ({
  service: { slug: name.toLowerCase().replace(/ /g, "-"), name },
  score,
  disqualified,
});

describe("ready cutoff", () => {
  const lastOf = (fn: unknown) => queriesOf(fn).at(-1);
  const setCutoff = async (value: string) => {
    const input = await screen.findByRole("spinbutton", { name: "Ready cutoff" });
    await userEvent.clear(input);
    await userEvent.type(input, `${value}{Enter}`);
  };

  test("a Ready row shows a pill per service at or above the cutoff, best first, none for a disqualified one", async () => {
    const lead = card({
      name: "Scored Ltd",
      status: "new",
      readiness: [
        fit("Cloud audit", 82),
        fit("Web build", 50),
        fit("Low fit", 49),
        fit("Banned", 95, true),
      ],
    });
    renderLeads(fakeLeads({ ready: [page([lead])] }, summary({ ready: 1 })));
    const row = (await screen.findByText("Scored Ltd")).closest("article") as HTMLElement;
    const pills = Array.from(row.querySelectorAll("[data-readiness]")).map((p) => p.textContent);
    expect(pills).toEqual(["Cloud audit82", "Web build50"]);
  });

  test("an empty Ready at a raised cutoff says so and Clear filter resets the cutoff", async () => {
    const fake = fakeLeads({});
    renderLeads(fake, { url: "/?cutoff=80" });
    expect(await screen.findByText("No ready leads match the filter.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => expect(lastOf(fake.leads.ready.$get)?.cutoff).toBeUndefined());
  });

  test("the cutoff starts at 50 and is not sent while it is the default", async () => {
    const fake = fakeLeads({});
    renderLeads(fake);
    expect(
      ((await screen.findByRole("spinbutton", { name: "Ready cutoff" })) as HTMLInputElement).value,
    ).toBe("50");
    await waitFor(() => expect(fake.leads.ready.$get).toHaveBeenCalled());
    expect(lastOf(fake.leads.ready.$get)?.cutoff).toBeUndefined();
  });

  test("changing the cutoff refetches Ready, the summary and Older with it and keeps it in the URL", async () => {
    const fake = fakeLeads({}, summary({ ready: 1 }));
    const { router } = renderLeads(fake);
    await statusText("1 ready");
    await setCutoff("70");
    await waitFor(() => expect(lastOf(fake.leads.ready.$get)?.cutoff).toBe("70"));
    await waitFor(() => expect(lastOf(fake.leads.summary.$get)?.cutoff).toBe("70"));
    await waitFor(() => expect(lastOf(fake.leads.older.$get)?.cutoff).toBe("70"));
    expect(router.state.location.search).toEqual({ cutoff: 70 });
    expect(queriesOf(fake.leads.contacted.$get).every((q) => q.cutoff === undefined)).toBe(true);
  });

  test("back at the default the cutoff leaves the URL", async () => {
    const fake = fakeLeads({});
    const { router } = renderLeads(fake, { url: "/?cutoff=70" });
    await setCutoff("50");
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });

  test("a cutoff in the URL is used, and one the API would refuse falls back to the default", async () => {
    const fake = fakeLeads({});
    renderLeads(fake, { url: "/?cutoff=30" });
    await waitFor(() => expect(lastOf(fake.leads.ready.$get)?.cutoff).toBe("30"));
    cleanup();
    const other = fakeLeads({});
    renderLeads(other, { url: "/?cutoff=150" });
    await waitFor(() => expect(other.leads.ready.$get).toHaveBeenCalled());
    expect(lastOf(other.leads.ready.$get)?.cutoff).toBeUndefined();
    expect(
      ((await screen.findByRole("spinbutton", { name: "Ready cutoff" })) as HTMLInputElement).value,
    ).toBe("50");
  });

  test("a value outside 0 to 100 is not applied", async () => {
    const fake = fakeLeads({});
    const { router } = renderLeads(fake);
    await setCutoff("150");
    await waitFor(() => expect(fake.leads.ready.$get).toHaveBeenCalled());
    expect(router.state.location.search).toEqual({});
  });

  test("Export carries the cutoff", async () => {
    catchDownloads();
    const fake = fakeLeads({ ready: [page([card()])] }, summary({ ready: 1 }));
    renderLeads(fake, { url: "/?cutoff=70" });
    await statusText("1 ready");
    await userEvent.click(screen.getByRole("button", { name: /Export/ }));
    await waitFor(() => expect(fake.leads.ready.export.$get).toHaveBeenCalled());
    expect(queriesOf(fake.leads.ready.export.$get)).toEqual([{ cutoff: "70" }]);
  });

  test("the link back from a lead keeps the cutoff", async () => {
    const fake = fakeLeads({});
    const { router } = renderLeads(fake, { url: "/?cutoff=70" });
    await waitFor(() => expect(lastOf(fake.leads.ready.$get)?.cutoff).toBe("70"));
    await act(() => router.navigate({ to: "/leads/$id", params: { id: "x" } }));
    await userEvent.click(await screen.findByRole("link", { name: "Back to the board" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(router.state.location.search).toEqual({ cutoff: 70 });
  });
});

describe("ready filter URL", () => {
  const lastReady = (fake: ReturnType<typeof fakeLeads>) => queriesOf(fake.leads.ready.$get).at(-1);

  test("values the API would refuse are dropped and the board loads unfiltered", async () => {
    const fake = fakeLeads({}, summary({ ready: 2 }));
    renderLeads(fake, { url: `/?foundBy=["nope"]` });
    await statusText("2 ready");
    expect(lastReady(fake)?.foundBy).toBeUndefined();
    expect(screen.queryByText("Could not load the leads.")).toBeNull();
  });

  test("valid values stay and the selection is sent in a stable order", async () => {
    const fake = fakeLeads({});
    renderLeads(fake, { url: `/?foundBy=["${HN}","nope","${ER}"]` });
    const [first, second] = [ER, HN].sort();
    await waitFor(() => expect(lastReady(fake)?.foundBy).toBe(`${first},${second}`));
  });

  test("a selection past 50 is cut to 50", async () => {
    const fake = fakeLeads({});
    const ids = JSON.stringify(
      Array.from(
        { length: 60 },
        (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      ),
    );
    renderLeads(fake, { url: `/?foundBy=${ids}` });
    await waitFor(() => expect(lastReady(fake)?.foundBy?.split(",")).toHaveLength(50));
  });

  test("the filter button carries a tooltip title", async () => {
    renderLeads(fakeLeads({}));
    expect((await screen.findByRole("button", { name: "Filter by pipeline" })).title).toBe(
      "Filter by pipeline",
    );
  });

  test("the link back from an unfiltered board carries no empty filters", async () => {
    const fake = fakeLeads({});
    const { router } = renderLeads(fake);
    await waitFor(() => expect(fake.leads.ready.$get).toHaveBeenCalled());
    await act(() => router.navigate({ to: "/leads/$id", params: { id: "x" } }));
    expect(
      (await screen.findByRole("link", { name: "Back to the board" })).getAttribute("href"),
    ).toBe("/");
  });

  test("the link back to the board from a lead keeps the board's filters", async () => {
    const fake = fakeLeads({});
    const { router } = renderLeads(fake, { url: `/?foundBy=["${HN}"]` });
    await waitFor(() => expect(lastReady(fake)?.foundBy).toBe(HN));
    await act(() => router.navigate({ to: "/leads/$id", params: { id: "x" } }));
    await userEvent.click(await screen.findByRole("link", { name: "Back to the board" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(router.state.location.search).toEqual({ foundBy: [HN] });
  });
});

describe("Export", () => {
  test("Export saves the workbook for the board's search and filters under the server's file name", async () => {
    const saved = catchDownloads();
    const fake = fakeLeads({ ready: [page([card()])] }, summary({ ready: 1 }));
    renderLeads(fake, { url: `/?foundBy=["${HN}"]` });
    await statusText("1 ready");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "acme");
    await waitFor(() => expect(queriesOf(fake.leads.ready.$get).at(-1)?.q).toBe("acme"));

    await userEvent.click(screen.getByRole("button", { name: /Export/ }));

    await waitFor(() => expect(saved).toEqual([WORKBOOK]));
    expect(queriesOf(fake.leads.ready.export.$get)).toEqual([{ q: "acme", foundBy: HN }]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("Export shows it is busy while the workbook builds and takes one click at a time", async () => {
    const saved = catchDownloads();
    const fake = fakeLeads({ ready: [page([card()])] }, summary({ ready: 1 }));
    let finish: (res: Response) => void = () => {};
    fake.leads.ready.export.$get.mockImplementation(
      () => new Promise<Response>((resolve) => (finish = resolve)),
    );
    renderLeads(fake);
    await statusText("1 ready");

    await userEvent.click(screen.getByRole("button", { name: /Export/ }));
    const busy = await screen.findByRole("button", { name: /Exporting…/ });
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(busy);
    expect(fake.leads.ready.export.$get).toHaveBeenCalledTimes(1);

    await act(async () => finish(workbook()));
    const idle = await screen.findByRole("button", { name: /^Export$/ });
    expect(idle.hasAttribute("aria-disabled")).toBe(false);
    expect(saved).toEqual([WORKBOOK]);
  });

  test("a workbook over the row limit names the sheet in place of the board", async () => {
    const saved = catchDownloads();
    const fake = fakeLeads({ ready: [page([card()])] }, summary({ ready: 1 }));
    fake.leads.ready.export.$get.mockImplementation(
      async () =>
        reply(422, {
          error: "too_many_rows",
          issues: [{ sheet: "Signal fields", rows: 1_048_577, limit: 1_048_576 }],
        }) as unknown as Response,
    );
    renderLeads(fake);
    await statusText("1 ready");

    await userEvent.click(screen.getByRole("button", { name: /Export/ }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Signal fields");
    expect(saved).toEqual([]);
    expect(screen.getByRole("heading", { name: "Ready" })).toBeTruthy();
  });

  test("Export is hidden while nothing is ready", async () => {
    renderLeads(fakeLeads({}, summary({ ready: 0 })));
    await screen.findAllByText("0 ready");
    expect(screen.queryByRole("button", { name: /Export/ })).toBeNull();
  });
});
