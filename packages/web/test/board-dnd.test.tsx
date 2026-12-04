import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import type { ReactNode } from "react";
import type { ApiClient } from "../src/api";
import { AuthProvider } from "../src/auth/use-auth";
import { ClientProvider } from "../src/client-context";
import { StatusChangeProvider } from "../src/leads/status-change";
import { LiveContext } from "../src/live/subscriptions";
import { LeadsScreen } from "../src/routes/leads";
import { reply, TEST_USER } from "./helpers";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const BIFF = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c01";
const HAPPY = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c02";
const CHARLEY = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c03";

const card = (overrides: Record<string, unknown>) => ({
  domain: "loman.example",
  status: "ready",
  statusReason: null,
  statusAt: ago(2),
  lastActivityAt: ago(2),
  prospect: true,
  probablyCold: false,
  score: 70,
  topService: { slug: "devops", name: "DevOps", fitScore: 86 },
  breakdown: [],
  why: null,
  pitched: [],
  latestEntry: null,
  ...overrides,
});

const biff = card({ companyId: BIFF, name: "Biff Ltd", domain: "biff.example", score: 80 });
const happy = card({ companyId: HAPPY, name: "Happy Ltd", domain: "happy.example", score: 60 });
const charley = card({
  companyId: CHARLEY,
  name: "Charley Ltd",
  domain: "charley.example",
  status: "contacted",
  prospect: false,
  pitched: ["Data sovereignty"],
  latestEntry: null,
});

const service = (slug: string, name: string) => ({
  slug,
  name,
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 1,
  active: true,
  rules: [],
  llmThreshold: 25,
});

const summary = {
  asOf: "2026-12-02T09:00:00.000Z",
  ready: 2,
  newlyReady: 0,
  contacted: 1,
  inTalks: 0,
  older: 0,
  fitting: 0,
  rejections: { below_cutoff: 0, llm_disqualified: 0, no_service_passes: 0 },
  disqualified: 0,
  hidden: 0,
};

type Reply = ReturnType<typeof reply>;

function fakeClient(
  post: (args: unknown) => Promise<Reply> = async () => reply(201, {}),
  older: unknown[] = [],
) {
  const list = (items: unknown[]) => mock(async () => reply(200, { items, nextCursor: null }));
  const posts = mock(async (args: unknown, _options?: unknown) => post(args));
  return {
    posts,
    client: {
      leads: {
        ready: { $get: list([biff, happy]) },
        contacted: { $get: list([charley]) },
        "in-talks": { $get: list([]) },
        older: { $get: list(older) },
        summary: { $get: mock(async () => reply(200, summary)) },
        ":companyId": { transitions: { $post: posts } },
      },
      services: {
        $get: mock(async () =>
          reply(200, [
            service("devops", "DevOps"),
            service("data-sovereignty", "Data sovereignty"),
          ]),
        ),
      },
    },
  };
}

const liveHandlers = new Set<(data: Uint8Array) => void>();
const live = {
  state: "live" as const,
  subscribe: (subject: string, handler: (data: Uint8Array) => void) => {
    if (subject !== LIVE.leads) return () => {};
    liveHandlers.add(handler);
    return () => liveHandlers.delete(handler);
  },
};

/** Sends the `willy.leads` payload as the live connection would. */
const deliverCards = (cards: unknown[]) =>
  act(async () => {
    const body = { asOf: new Date().toISOString(), data: { cards, removed: [] } };
    for (const handler of [...liveHandlers])
      handler(new TextEncoder().encode(JSON.stringify(body)));
  });

function providers(fake: object, children: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>
        <AuthProvider user={TEST_USER} attachments signOut={async () => {}} locked={false}>
          <LiveContext.Provider value={live}>
            <StatusChangeProvider>{children}</StatusChangeProvider>
          </LiveContext.Provider>
        </AuthProvider>
      </ClientProvider>
    </QueryClientProvider>
  );
}

function renderBoard(fake: object) {
  const root = createRootRoute({ component: LeadsScreen });
  const detail = createRoute({ getParentRoute: () => root, path: "/leads/$id" });
  const router = createRouter({
    routeTree: root.addChildren([detail]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(providers(fake, <RouterProvider router={router} />));
}

const column = (name: string) => screen.getByRole("region", { name });
const inColumn = (name: string, lead: string) => within(column(name)).queryByText(lead) !== null;
const advance = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

let user: ReturnType<typeof userEvent.setup>;
const scope = globalThis as { jest?: typeof jest };

beforeEach(() => {
  localStorage.clear();
  jest.useFakeTimers();
  scope.jest = jest;
  user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
});

afterEach(() => {
  Element.prototype.getBoundingClientRect = realRect;
  delete scope.jest;
  cleanup();
  act(() => {
    jest.runOnlyPendingTimers();
  });
  jest.useRealTimers();
});

const COLUMNS: Record<string, [number, number]> = {
  "ready-title": [0, 400],
  "contacted-title": [420, 800],
  "talks-title": [820, 1200],
};
const HALVES: Record<string, [number, number]> = {
  "talks:talking": [0, 300],
  "talks:replied": [300, 600],
};
const rectOf = (left: number, top: number, width: number, height: number) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
  x: left,
  y: top,
  toJSON: () => ({}),
});
const realRect = Element.prototype.getBoundingClientRect;

/** Gives the columns, their cards and the In talks halves layout, which happy-dom lacks. */
function stubRects() {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const half = HALVES[this.getAttribute("data-drop-id") ?? ""];
    if (half) return rectOf(820, half[0], 380, 300);
    if (this.hasAttribute("data-closing-strip")) return rectOf(16, 450, 1168, 100);
    const name = this.tagName === "SECTION" ? this.getAttribute("aria-labelledby") : null;
    const column = COLUMNS[name ?? ""];
    if (column) return rectOf(column[0], 0, column[1] - column[0], 600);
    if (this.hasAttribute("data-drag-overlay")) {
      const held = document.querySelector("[data-drag-handle][aria-pressed=true]");
      return (held?.closest("article") ?? this).getBoundingClientRect();
    }
    if (this.tagName === "ARTICLE" || this.hasAttribute("data-drag-handle")) {
      const owner = this.closest("section")?.getAttribute("aria-labelledby") ?? "";
      const own = COLUMNS[owner];
      if (own) return rectOf(own[0] + 20, 100, own[1] - own[0] - 40, 100);
    }
    return rectOf(0, 0, 0, 0);
  };
}

const handleOf = (lead: string) => screen.getByRole("button", { name: `Move ${lead}` });
const closing = () => screen.queryByRole("group", { name: "Closing states" });

async function pickUp(lead: string) {
  handleOf(lead).focus();
  await user.keyboard(" ");
}

describe("dragging leads", () => {
  test("the closing targets are absent at rest and present once a card is picked up with the keyboard", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Biff Ltd");
    expect(closing()).toBeNull();
    await pickUp("Biff Ltd");
    const strip = within(screen.getByRole("group", { name: "Closing states" }));
    for (const label of ["Won", "Lost", "Cold", "Disqualify"]) {
      expect(strip.getByText(label)).toBeTruthy();
    }
    expect(strip.getByText("To mark do not contact, use the card's menu.")).toBeTruthy();
    expect(strip.queryByText(/^Do not contact$/i)).toBeNull();
  });

  test("Escape cancels the drag and moves nothing, with focus back on the handle", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await pickUp("Biff Ltd");
    await user.keyboard("{Escape}");
    expect(closing()).toBeNull();
    expect(inColumn("Ready", "Biff Ltd")).toBe(true);
    expect(posts).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(handleOf("Biff Ltd"));
  });

  test("a live payload during a drag refetches the lists only after the drop is cancelled", async () => {
    const { client } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await advance(0);
    const ready = client.leads.ready.$get;
    const before = ready.mock.calls.length;
    await pickUp("Biff Ltd");
    await deliverCards([{ ...biff, score: 10 }]);
    await advance(40_000);
    expect(ready.mock.calls.length).toBe(before);
    await user.keyboard("{Escape}");
    await advance(0);
    expect(ready.mock.calls.length).toBeGreaterThan(before);
  });

  test("moving a card over a column announces where it is over, and a drop announces nothing itself", async () => {
    stubRects();
    renderBoard(fakeClient().client);
    await screen.findByText("Biff Ltd");
    const spoken = () =>
      screen
        .getAllByRole("status")
        .map((r) => r.textContent)
        .join(" ");
    await pickUp("Biff Ltd");
    expect(spoken()).toContain("Biff Ltd is over Ready.");
    await user.keyboard("{ArrowRight}");
    expect(spoken()).toContain("Biff Ltd is over Contacted.");
    await user.keyboard(" ");
    expect(spoken()).not.toContain("dropped");
  });

  test("a keyboard drop on Contacted opens the contacted dialog and posts nothing yet", async () => {
    stubRects();
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await pickUp("Biff Ltd");
    await user.keyboard("{ArrowRight}");
    await user.keyboard(" ");
    expect(await screen.findByRole("dialog", { name: "Mark Biff Ltd contacted" })).toBeTruthy();
    expect(posts).not.toHaveBeenCalled();
  });

  test("dropping a lead that is not a prospect on Ready asks to re-qualify it, and cancelling moves nothing", async () => {
    stubRects();
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Charley Ltd");
    await pickUp("Charley Ltd");
    await user.keyboard("{ArrowLeft}");
    await user.keyboard(" ");
    const dialog = await screen.findByRole("dialog", { name: "Re-qualify this lead?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(inColumn("contacted", "Charley Ltd")).toBe(true);
    expect(posts).not.toHaveBeenCalled();
  });

  test("dropping a card back on its own state moves nothing", async () => {
    stubRects();
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Charley Ltd");
    await pickUp("Charley Ltd");
    await user.keyboard(" ");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.queryByRole("region", { name: /notifications/i })?.textContent ?? "",
    ).not.toContain("Charley");
    expect(posts).not.toHaveBeenCalled();
  });

  test("over In talks the halves fill the column outside its scroll area, and a drop on one moves the card", async () => {
    stubRects();
    const { client } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await pickUp("Biff Ltd");
    await user.keyboard("{ArrowRight}{ArrowRight}");
    const halves = screen.getByRole("group", { name: /In talks/ });
    expect(halves.closest("[tabindex='0']")).toBeNull();
    expect(within(halves).getByText("In talks, talking")).toBeTruthy();
    expect(within(halves).getByText("In talks, replied")).toBeTruthy();
    await user.keyboard("{ArrowDown}");
    await user.keyboard(" ");
    expect(inColumn("In talks", "Biff Ltd")).toBe(true);
    expect(inColumn("Ready", "Biff Ltd")).toBe(false);
  });

  test("a keyboard drop on the middle of In talks lands on a half and moves the card", async () => {
    stubRects();
    const { client } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await pickUp("Biff Ltd");
    await user.keyboard("{ArrowRight}{ArrowRight}");
    await user.keyboard(" ");
    expect(inColumn("In talks", "Biff Ltd")).toBe(true);
    expect(inColumn("Ready", "Biff Ltd")).toBe(false);
  });

  test("the halves cover only the part of In talks above the fold and the closing states", async () => {
    stubRects();
    const height = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 500 });
    try {
      renderBoard(fakeClient().client);
      await screen.findByText("Biff Ltd");
      await pickUp("Biff Ltd");
      await user.keyboard("{ArrowRight}{ArrowRight}");
      const halves = screen.getByRole("group", { name: /In talks/ });
      expect([halves.style.top, halves.style.height]).toEqual(["0px", "450px"]);
      await user.keyboard("{Escape}");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
    }
  });
});
