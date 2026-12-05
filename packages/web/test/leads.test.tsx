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
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
    statusReason: null,
    statusAt: ago(2),
    lastActivityAt: ago(2),
    prospect: true,
    probablyCold: false,
    score: 74,
    topService: { slug: "devops", name: "DevOps", fitScore: 86 },
    breakdown: [
      { name: "fit", value: 0.9, reason: "devops fit 90" },
      { name: "source", value: 0.5, reason: "YC directory 0.5" },
    ],
    why: { text: "Runs Kubernetes on AWS.", uncited: false, label: "s2", key: "hosting:aws" },
    pitched: [],
    firstSource: null,
    otherSources: 0,
    notResearched: false,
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

const SOURCES = [
  { id: "7d5c1a90-2b6e-4f3a-8c10-1a2b3c4d5e01", name: "EuropeanRemote" },
  { id: "7d5c1a90-2b6e-4f3a-8c10-1a2b3c4d5e02", name: "HackerNews" },
];
const [ER, HN] = SOURCES.map((s) => s.id) as [string, string];

const SERVICES = [
  { slug: "devops", name: "DevOps", active: true },
  { slug: "web", name: "Web", active: true },
  { slug: "legacy", name: "Legacy", active: false },
];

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
    services: { $get: mock(async () => reply(200, SERVICES)) },
    sources: { $get: mock(async () => reply(200, SOURCES)) },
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
    validateSearch: (s: Record<string, unknown>) => ({
      cite: typeof s.cite === "string" ? s.cite : undefined,
    }),
  });
  const router = createRouter({
    routeTree: root.addChildren([board, detail]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>
        <AuthProvider user={user} attachments signOut={async () => {}} locked={locked}>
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
  test("ready rows show name, domain, the service with its fit score and the cited why with its label", async () => {
    const lead = card({ name: "Taxfix", domain: "taxfix.example" });
    renderLeads(fakeLeads({ ready: [page([lead])] }, summary({ ready: 1 })));
    const row = (await screen.findByText("Taxfix")).closest("article") as HTMLElement;
    expect(within(row).queryByText("1")).toBeNull();
    expect(within(row).getByText("taxfix.example")).toBeTruthy();
    expect(within(row).getByText("DevOps")).toBeTruthy();
    expect(within(row).getByText("86")).toBeTruthy();
    expect(within(row).getByText("Runs Kubernetes on AWS.")).toBeTruthy();
    const cite = within(row).getByRole("link", { name: "[s2]" });
    expect(cite.getAttribute("href")).toContain("cite=hosting%3Aaws");
  });

  test("a ready row of a lead fitted without research says so", async () => {
    renderLeads(
      fakeLeads(
        {
          ready: [
            page([
              card({ name: "Unread Ltd", notResearched: true }),
              card({ name: "Read Ltd", notResearched: false }),
            ]),
          ],
        },
        summary({ ready: 2 }),
      ),
    );
    const unread = (await screen.findByText("Unread Ltd")).closest("article") as HTMLElement;
    expect(within(unread).getByText("Not researched")).toBeTruthy();
    const read = screen.getByText("Read Ltd").closest("article") as HTMLElement;
    expect(within(read).queryByText("Not researched")).toBeNull();
  });

  test("a board card made without a brief carries the Not researched tag", async () => {
    renderLeads(
      fakeLeads({
        contacted: [
          page([
            card({ name: "Unread Ltd", status: "contacted", notResearched: true }),
            card({ name: "Read Ltd", status: "contacted", notResearched: false }),
          ]),
        ],
      }),
    );
    const unread = (await screen.findByText("Unread Ltd")).closest("article") as HTMLElement;
    expect(within(unread).getByText("Not researched")).toBeTruthy();
    const read = screen.getByText("Read Ltd").closest("article") as HTMLElement;
    expect(within(read).queryByText("Not researched")).toBeNull();
  });

  test("the score button lists the factors with their reasons", async () => {
    renderLeads(fakeLeads({ ready: [page([card()])] }, summary({ ready: 1 })));
    await userEvent.click(await screen.findByRole("button", { name: /score/i }));
    expect(await screen.findByText("devops fit 90", { exact: false })).toBeTruthy();
    expect(screen.getByText("YC directory 0.5", { exact: false })).toBeTruthy();
  });

  test('rows that became ready after the user\'s looked-at time are marked new and the header says "5 ready · 2 new since you looked"', async () => {
    const fresh = card({ name: "Fresh Ltd", statusAt: ago(0.5) });
    const stale = card({ name: "Stale Ltd", statusAt: ago(3) });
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
      firstSource: string | null,
      otherSources: number,
    ) => card({ name, status, statusAt: ago(3), firstSource, otherSources });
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

  test("a card without a source says nothing about where it was found", async () => {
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

  test("the summary is asked for the user's looked-at time", async () => {
    const since = ago(1);
    const fake = fakeLeads({}, summary({ ready: 1, newlyReady: 1 }));
    renderLeads(fake, { user: { ...TEST_USER, leadsLookedAt: since } });
    await statusText("1 ready · 1 new since you looked");
    expect(queriesOf(fake.leads.summary.$get)[0]?.since).toBe(since);
  });

  test("an empty Ready shows the nod and how many companies willy is still fitting", async () => {
    renderLeads(fakeLeads({}, summary({ fitting: 42 })));
    expect(await screen.findByText("No leads today. Even Willy took Sundays off.")).toBeTruthy();
    expect(screen.getByText("willy is still fitting 42 companies.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open System" })).toBeTruthy();
  });

  test("an empty Ready with nothing left to fit says so with a nod instead of a zero count", async () => {
    renderLeads(fakeLeads({}, summary({ fitting: 0 })));
    expect(
      await screen.findByText('Nothing left to fit. "A salesman is got to dream, boy."'),
    ).toBeTruthy();
    expect(screen.queryByText(/still fitting/)?.textContent).toBeUndefined();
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

describe("ready service filter", () => {
  const filterButton = () => screen.findByRole("button", { name: /^Filter by service/ });
  const openMenu = async () => userEvent.click(await filterButton());
  const lastReady = (fake: ReturnType<typeof fakeLeads>) => queriesOf(fake.leads.ready.$get).at(-1);

  test("the filter menu lists the active services and All services, nothing selected", async () => {
    renderLeads(fakeLeads({}));
    await openMenu();
    const items = await screen.findAllByRole("menuitemcheckbox");
    expect(items.map((i) => i.textContent)).toEqual(["All services", "DevOps", "Web"]);
    expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
  });

  test("choosing services filters Ready and its count, keeps the menu open and names them on the button", async () => {
    const fake = fakeLeads({}, summary({ ready: 3 }));
    const { router } = renderLeads(fake);
    await statusText("3 ready");
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "DevOps" }));
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Web" }));
    expect(
      screen.getByRole("menuitemcheckbox", { name: "DevOps" }).getAttribute("aria-checked"),
    ).toBe("true");
    await waitFor(() => expect(lastReady(fake)?.services).toBe("devops,web"));
    expect(queriesOf(fake.leads.summary.$get).at(-1)?.services).toBe("devops,web");
    for (const other of [fake.leads.contacted, fake.leads["in-talks"], fake.leads.older]) {
      expect(queriesOf(other.$get).every((q) => q.services === undefined)).toBe(true);
    }
    expect(router.state.location.search).toEqual({ services: ["devops", "web"] });
    expect(
      await screen.findByRole("button", { name: "Filter by service: DevOps, Web", hidden: true }),
    ).toBeTruthy();
  });

  test("All services clears the filter", async () => {
    const fake = fakeLeads({});
    const { router } = renderLeads(fake, { url: '/?services=["devops"]' });
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "All services" }));
    await waitFor(() => expect(lastReady(fake)?.services).toBeUndefined());
    expect(router.state.location.search).toEqual({});
    expect(
      await screen.findByRole("button", { name: "Filter by service", hidden: true }),
    ).toBeTruthy();
  });

  test("a filter in the URL is applied and shown selected on first load", async () => {
    const fake = fakeLeads({});
    renderLeads(fake, { url: '/?services=["web"]' });
    await openMenu();
    expect(
      (await screen.findByRole("menuitemcheckbox", { name: "Web" })).getAttribute("aria-checked"),
    ).toBe("true");
    expect(queriesOf(fake.leads.ready.$get)[0]?.services).toBe("web");
    expect(
      await screen.findByRole("button", { name: "Filter by service: Web", hidden: true }),
    ).toBeTruthy();
  });

  test("a filter with no ready lead says so and offers to clear it", async () => {
    const fake = fakeLeads({}, summary({ fitting: 5 }));
    renderLeads(fake, { url: '/?services=["web"]' });
    expect(await screen.findByText("No ready leads match the filter.")).toBeTruthy();
    expect(screen.queryByText("No leads today. Even Willy took Sundays off.")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => expect(lastReady(fake)?.services).toBeUndefined());
    expect(await screen.findByText("No leads today. Even Willy took Sundays off.")).toBeTruthy();
  });
});

describe("ready source filter", () => {
  const openMenu = async () =>
    userEvent.click(await screen.findByRole("button", { name: /^Filter by source/ }));
  const lastReady = (fake: ReturnType<typeof fakeLeads>) => queriesOf(fake.leads.ready.$get).at(-1);

  test("the source menu lists every source and All sources, nothing selected", async () => {
    renderLeads(fakeLeads({}));
    await openMenu();
    const items = await screen.findAllByRole("menuitemcheckbox");
    expect(items.map((i) => i.textContent)).toEqual([
      "All sources",
      "EuropeanRemote",
      "HackerNews",
    ]);
    expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
  });

  test("choosing sources filters Ready and its count with the service filter, and names them on the button", async () => {
    const fake = fakeLeads({}, summary({ ready: 3 }));
    const { router } = renderLeads(fake, { url: '/?services=["web"]' });
    await statusText("3 ready");
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "EuropeanRemote" }));
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "HackerNews" }));
    await waitFor(() => expect(lastReady(fake)?.sources).toBe(`${ER},${HN}`));
    expect(lastReady(fake)?.services).toBe("web");
    expect(queriesOf(fake.leads.summary.$get).at(-1)?.sources).toBe(`${ER},${HN}`);
    for (const other of [fake.leads.contacted, fake.leads["in-talks"], fake.leads.older]) {
      expect(queriesOf(other.$get).every((q) => q.sources === undefined)).toBe(true);
    }
    expect(router.state.location.search).toEqual({ services: ["web"], sources: [ER, HN] });
    expect(
      await screen.findByRole("button", {
        name: "Filter by source: EuropeanRemote, HackerNews",
        hidden: true,
      }),
    ).toBeTruthy();
  });

  test("All sources clears only the source filter", async () => {
    const fake = fakeLeads({});
    const { router } = renderLeads(fake, { url: `/?services=["web"]&sources=["${ER}"]` });
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "All sources" }));
    await waitFor(() => expect(lastReady(fake)?.sources).toBeUndefined());
    expect(lastReady(fake)?.services).toBe("web");
    expect(router.state.location.search).toEqual({ services: ["web"] });
  });

  test("an empty Ready under a source filter says so and Clear filter clears both filters", async () => {
    const fake = fakeLeads({});
    renderLeads(fake, { url: `/?services=["web"]&sources=["${HN}"]` });
    expect(await screen.findByText("No ready leads match the filter.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => expect(lastReady(fake)?.sources).toBeUndefined());
    expect(lastReady(fake)?.services).toBeUndefined();
  });
});

describe("ready filter URL", () => {
  const lastReady = (fake: ReturnType<typeof fakeLeads>) => queriesOf(fake.leads.ready.$get).at(-1);

  test("values the API would refuse are dropped and the board loads unfiltered", async () => {
    const fake = fakeLeads({}, summary({ ready: 2 }));
    renderLeads(fake, { url: `/?services=["Not A Slug"]&sources=["nope"]` });
    await statusText("2 ready");
    expect(lastReady(fake)?.services).toBeUndefined();
    expect(lastReady(fake)?.sources).toBeUndefined();
    expect(screen.queryByText("Could not load the leads.")).toBeNull();
  });

  test("valid values stay and the selection is sent in a stable order", async () => {
    const fake = fakeLeads({});
    renderLeads(fake, { url: `/?services=["web","bad slug","devops"]` });
    await waitFor(() => expect(lastReady(fake)?.services).toBe("devops,web"));
  });

  test("a selection past 50 is cut to 50", async () => {
    const fake = fakeLeads({});
    const slugs = JSON.stringify(
      Array.from({ length: 60 }, (_, i) => `svc-${String(i).padStart(2, "0")}`),
    );
    renderLeads(fake, { url: `/?services=${slugs}` });
    await waitFor(() => expect(lastReady(fake)?.services?.split(",")).toHaveLength(50));
  });

  test("both filter buttons carry a tooltip title", async () => {
    renderLeads(fakeLeads({}));
    expect((await screen.findByRole("button", { name: "Filter by service" })).title).toBe(
      "Filter by service",
    );
    expect(screen.getByRole("button", { name: "Filter by source" }).title).toBe("Filter by source");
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
    const { router } = renderLeads(fake, { url: `/?services=["web"]&sources=["${HN}"]` });
    await waitFor(() => expect(lastReady(fake)?.services).toBe("web"));
    await act(() => router.navigate({ to: "/leads/$id", params: { id: "x" } }));
    await userEvent.click(await screen.findByRole("link", { name: "Back to the board" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(router.state.location.search).toEqual({ services: ["web"], sources: [HN] });
  });
});

describe("Export", () => {
  test("Export saves the workbook for the board's search and filters under the server's file name", async () => {
    const saved = catchDownloads();
    const fake = fakeLeads({ ready: [page([card()])] }, summary({ ready: 1 }));
    renderLeads(fake, { url: `/?services=["web"]&sources=["${HN}"]` });
    await statusText("1 ready");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "acme");
    await waitFor(() => expect(queriesOf(fake.leads.ready.$get).at(-1)?.q).toBe("acme"));

    await userEvent.click(screen.getByRole("button", { name: /Export/ }));

    await waitFor(() => expect(saved).toEqual([WORKBOOK]));
    expect(queriesOf(fake.leads.ready.export.$get)).toEqual([
      { q: "acme", services: "web", sources: HN },
    ]);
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
