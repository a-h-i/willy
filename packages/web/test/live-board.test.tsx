import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import type { ApiClient } from "../src/api";
import { AuthProvider } from "../src/auth/use-auth";
import { ClientProvider } from "../src/client-context";
import { StatusChangeProvider } from "../src/leads/status-change";
import { LiveContext } from "../src/live/subscriptions";
import { LeadsScreen } from "../src/routes/leads";
import { reply as plainReply, TEST_USER } from "./helpers";

const base = Date.parse("2026-12-02T10:00:00.000Z");
const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
const id = (n: number) => `6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b9c${String(n).padStart(2, "0")}`;

const card = (n: number, overrides: Record<string, unknown> = {}) => ({
  companyId: id(n),
  name: `Loman ${n}`,
  domain: `loman${n}.example`,
  status: "ready",
  statusAt: at(-3600),
  readyAt: at(-3600),
  lastActivityAt: at(-3600),
  prospect: true,
  probablyCold: false,
  pitched: [],
  firstFoundBy: null,
  otherFoundBy: 0,
  latestEntry: null,
  readiness: [],
  ...overrides,
});

const scored = (score: number) => [
  { service: { slug: "audit", name: "Cloud audit" }, score, disqualified: false },
];

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  ...plainReply(status, body),
  headers: new Headers(headers),
});

const summary = {
  asOf: at(0),
  ready: 0,
  newlyReady: 0,
  contacted: 0,
  inTalks: 0,
  older: 0,
  fitting: 0,
  disqualified: 0,
  hidden: 0,
};

interface Lists {
  ready?: unknown[];
  contacted?: unknown[];
  inTalks?: unknown[];
  nextCursor?: string | null;
  /** Lists answer only once this settles, from the second call on. */
  gate?: Promise<void>;
}

/** A fake client whose lists answer with what `lists` holds when called. */
function fakeBoard(lists: Lists) {
  const list = (key: keyof Lists) => {
    let n = 0;
    return mock(async (_arg: unknown) => {
      const items = lists[key] ?? [];
      if (n++ > 0) await lists.gate;
      return reply(
        200,
        { items, nextCursor: lists.nextCursor ?? null },
        { "X-Willy-As-Of": at(0) },
      );
    });
  };
  return {
    services: {
      $get: mock(async () =>
        reply(200, [
          {
            slug: "devops",
            name: "DevOps",
            pitch: "",
            priceNotes: "",
            targetSignals: [],
            disqualifiers: [],
            active: true,
          },
        ]),
      ),
    },
    pipelines: { $get: mock(async () => reply(200, [])) },
    leads: {
      ready: { $get: list("ready") },
      contacted: { $get: list("contacted") },
      "in-talks": { $get: list("inTalks") },
      older: { $get: list(undefined as never) },
      summary: { $get: mock(async () => reply(200, summary, { "X-Willy-As-Of": at(0) })) },
    },
  };
}

function renderBoard(fake: object, url = "/") {
  const handlers = new Set<(data: Uint8Array) => void>();
  const live = {
    state: "live" as const,
    subscribe: (subject: string, handler: (data: Uint8Array) => void) => {
      if (subject !== LIVE.leads) return () => {};
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
  const root = createRootRoute({ component: LeadsScreen });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>
        <AuthProvider
          user={TEST_USER}
          attachments
          oidc={null}
          passwordLogin
          signOut={async () => {}}
          locked={false}
        >
          <LiveContext.Provider value={live}>
            <StatusChangeProvider>
              <RouterProvider router={router} />
            </StatusChangeProvider>
          </LiveContext.Provider>
        </AuthProvider>
      </ClientProvider>
    </QueryClientProvider>,
  );
  const deliver = (payload: { cards?: unknown[]; removed?: string[] }, asOf = at(10)) =>
    act(async () => {
      const body = {
        asOf,
        data: { cards: payload.cards ?? [], removed: payload.removed ?? [] },
      };
      for (const handler of [...handlers]) handler(new TextEncoder().encode(JSON.stringify(body)));
    });
  return { deliver, queryClient };
}

const calls = (fn: unknown) => (fn as { mock: { calls: unknown[] } }).mock.calls.length;
const settle = () => act(async () => new Promise((r) => setTimeout(r, 30)));

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => cleanup());

describe("live board", () => {
  test("a changed card in a loaded Ready list is replaced in place", async () => {
    const fake = fakeBoard({ ready: [card(1), card(2)] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(1, { name: "Loman Renamed" })] });
    expect(await screen.findByText("Loman Renamed")).toBeTruthy();
    expect(screen.queryByText("Loman 1")).toBeNull();
    await settle();
    expect(calls(fake.leads.ready.$get)).toBe(1);
  });

  test("a card whose place in Ready moved refetches Ready", async () => {
    const fake = fakeBoard({ ready: [card(1), card(2)] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(1, { readiness: scored(70) })] });
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(2));
  });

  test("a new card whose score reaches the cutoff enters Ready", async () => {
    const fake = fakeBoard({ ready: [card(1, { status: "new", readiness: scored(60) })] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(2, { status: "new", readiness: scored(49) })] });
    await settle();
    expect(calls(fake.leads.ready.$get)).toBe(1);
    await deliver({ cards: [card(2, { status: "new", readiness: scored(50) })] });
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(2));
  });

  test("at a raised cutoff a card crossing it shows the new marker of the refetched list, not the payload's", async () => {
    localStorage.setItem("willy.leads.lookedAt", at(-60));
    const lists: Lists = { ready: [card(1, { status: "new", readiness: scored(90) })] };
    const fake = fakeBoard(lists);
    const { deliver } = renderBoard(fake, "/?cutoff=80");
    await screen.findByText("Loman 1");
    lists.ready = [
      card(1, { status: "new", readiness: scored(90) }),
      card(2, { status: "new", readiness: scored(85), readyAt: at(5) }),
    ];
    await deliver({
      cards: [card(2, { status: "new", readiness: scored(85), readyAt: at(-7200) })],
    });

    const row = (await screen.findByText("Loman 2")).closest("article") as HTMLElement;
    expect(within(row).getByText("new")).toBeTruthy();
    expect(calls(fake.leads.ready.$get)).toBe(2);
  });

  test("a new card whose score falls below the cutoff leaves Ready", async () => {
    const fake = fakeBoard({ ready: [card(1, { status: "new", readiness: scored(60) })] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(1, { status: "new", readiness: scored(10) })] });
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(2));
  });

  test("a new card that stays above the cutoff is replaced in place, and a person's ready card stays whatever its score", async () => {
    const fake = fakeBoard({
      ready: [
        card(2, { status: "new", readiness: scored(60) }),
        card(1, { readiness: scored(10) }),
      ],
    });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({
      cards: [
        card(2, { name: "Loman Renamed", status: "new", readiness: scored(60) }),
        card(1, { name: "Loman Kept", readiness: scored(10) }),
      ],
    });
    expect(await screen.findByText("Loman Renamed")).toBeTruthy();
    expect(await screen.findByText("Loman Kept")).toBeTruthy();
    await settle();
    expect(calls(fake.leads.ready.$get)).toBe(1);
  });

  test("a card that moved to Contacted refetches both lists", async () => {
    const fake = fakeBoard({
      ready: [card(1), card(2)],
      contacted: [card(9, { status: "contacted" })],
    });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(1, { status: "contacted", statusAt: at(5) })] });
    await waitFor(() => {
      expect(calls(fake.leads.ready.$get)).toBe(2);
      expect(calls(fake.leads.contacted.$get)).toBe(2);
    });
  });

  test("an absent card that sorts before the last loaded card refetches its list, one after it is ignored", async () => {
    const fake = fakeBoard({ ready: [card(20), card(1)], nextCursor: "1" });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(0)] });
    await settle();
    expect(calls(fake.leads.ready.$get)).toBe(1);
    await deliver({ cards: [card(31)] });
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(2));
  });

  test("a fully loaded list refetches for any new card of its column", async () => {
    const fake = fakeBoard({ ready: [card(1), card(20)] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(30, { statusAt: at(-7200) })] });
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(2));
  });

  test("under a search an absent card after the last loaded card is ignored", async () => {
    const fake = fakeBoard({ ready: [card(20), card(1)] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search leads" }), "loman");
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(2));
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(0)] });
    await settle();
    expect(calls(fake.leads.ready.$get)).toBe(2);
    await deliver({ cards: [card(31)] });
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(3));
  });

  test("a removed company leaves every list", async () => {
    const fake = fakeBoard({ ready: [card(1), card(2)] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ removed: [id(1)] });
    await waitFor(() => expect(screen.queryByText("Loman 1")?.textContent).toBeUndefined());
    expect(screen.getByText("Loman 2")).toBeTruthy();
  });

  test("the summary refetches once within 2 seconds of a burst", async () => {
    const fake = fakeBoard({ ready: [card(1), card(2)] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await waitFor(() => expect(calls(fake.leads.summary.$get)).toBe(1));
    await deliver({ cards: [card(1, { name: "A" })] }, at(10));
    await deliver({ cards: [card(1, { name: "B" })] }, at(11));
    await deliver({ cards: [card(1, { name: "C" })] }, at(12));
    await settle();
    expect(calls(fake.leads.summary.$get)).toBe(2);
  });

  test("a payload older than the list's data never overwrites it", async () => {
    const fake = fakeBoard({ ready: [card(1), card(2)] });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await deliver({ cards: [card(1, { name: "Stale" })] }, at(-5));
    await settle();
    expect(screen.queryByText("Stale")).toBeNull();
    expect(screen.getByText("Loman 1")).toBeTruthy();
  });

  test("a payload during a refetch is not lost to the older reply", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lists: Lists = { ready: [card(1), card(2)], gate };
    const fake = fakeBoard(lists);
    const { deliver, queryClient } = renderBoard(fake);
    await screen.findByText("Loman 1");
    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: ["leads", "ready"] });
    });
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(2));
    lists.ready = [card(1, { name: "Loman Fresh" }), card(2)];
    await deliver({ cards: [card(1, { name: "Loman Fresh" })] });
    await act(async () => release());
    await waitFor(() => expect(calls(fake.leads.ready.$get)).toBe(3));
    await settle();
    expect(screen.getByText("Loman Fresh")).toBeTruthy();
    expect(screen.queryByText("Loman 1")).toBeNull();
  });

  test("the board no longer polls", async () => {
    jest.useFakeTimers();
    try {
      const fake = fakeBoard({ ready: [card(1)] });
      renderBoard(fake);
      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      await screen.findByText("Loman 1");
      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(calls(fake.leads.ready.$get)).toBe(1);
      expect(calls(fake.leads.summary.$get)).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("live board during a held move", () => {
  test("a payload during a held move is applied after release, newest only", async () => {
    const gate = new Promise<void>(() => {});
    const fake = fakeBoard({ ready: [card(1), card(2)], gate });
    const { deliver } = renderBoard(fake);
    await screen.findByText("Loman 2");
    const row = screen.getByText("Loman 1").closest("article") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Mark contacted" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: "DevOps" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Mark contacted" }));
    await deliver({ cards: [card(2, { name: "Loman First" })] }, at(10));
    await deliver({ cards: [card(2, { name: "Loman Second" })] }, at(11));
    await settle();
    expect(screen.queryByText("Loman First")).toBeNull();
    expect(screen.queryByText("Loman Second")).toBeNull();
    await userEvent.click(
      within(screen.getByRole("region", { name: /notifications/i })).getByRole("button", {
        name: "Undo",
      }),
    );
    await waitFor(() => expect(document.body.textContent).toContain("Loman Second"));
    expect(screen.queryByText("Loman First")).toBeNull();
  });
});
