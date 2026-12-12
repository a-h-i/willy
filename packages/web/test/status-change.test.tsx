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
import type { UserStatus } from "@willy/shared";
import { type ReactNode, useState } from "react";
import type { ApiClient } from "../src/api";
import { AuthProvider } from "../src/auth/use-auth";
import { ClientProvider } from "../src/client-context";
import {
  type MovableLead,
  StatusChangeProvider,
  UNDO_MS,
  useStatusChange,
} from "../src/leads/status-change";
import { LEAD_KEYS } from "../src/leads/use-lead-lists";
import { LeadView } from "../src/routes/lead";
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
  statusAt: ago(2),
  lastActivityAt: ago(2),
  prospect: true,
  probablyCold: false,
  pitched: [],
  latestEntry: null,
  readiness: [],
  ...overrides,
});

const biff = card({ companyId: BIFF, name: "Biff Ltd", domain: "biff.example" });
const happy = card({ companyId: HAPPY, name: "Happy Ltd", domain: "happy.example" });
const charley = card({
  companyId: CHARLEY,
  name: "Charley Ltd",
  domain: "charley.example",
  status: "contacted",
  prospect: false,
  pitched: ["Data sovereignty"],
  latestEntry: null,
});

const bernard = card({
  companyId: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c05",
  name: "Bernard Ltd",
  domain: "bernard.example",
  status: "talking",
  prospect: false,
});

const service = (slug: string, name: string) => ({
  slug,
  name,
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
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
  ready: unknown[] = [biff, happy],
) {
  const list = (items: unknown[]) => mock(async () => reply(200, { items, nextCursor: null }));
  const posts = mock(async (args: unknown, _options?: unknown) => post(args));
  return {
    posts,
    client: {
      leads: {
        ready: { $get: list(ready) },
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

function providers(
  fake: object,
  children: ReactNode,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return (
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
          <StatusChangeProvider>{children}</StatusChangeProvider>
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
const row = (lead: string) => screen.getByText(lead).closest("article") as HTMLElement;
const toasts = () => screen.getByRole("region", { name: /notifications/i });
const advance = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

/** Real milliseconds pass between a toast opening and the next advance; fake time runs on from there. */
const MARGIN = 100;

const biffLead: MovableLead = {
  companyId: BIFF,
  name: "Biff Ltd",
  status: "ready",
  prospect: true,
  pitched: [],
};

/** Requests one move, as the lead page's status controls will. */
function MoveButton({ lead, to }: { lead: MovableLead; to: UserStatus }) {
  const { requestMove } = useStatusChange();
  return (
    <button type="button" onClick={() => requestMove(lead, to)}>
      Move
    </button>
  );
}

const biffDetail = {
  company: {
    id: BIFF,
    domain: "biff.example",
    name: "Biff Ltd",
    firstSeenAt: ago(9),
    lastSeenAt: ago(1),
    lastEnrichedAt: ago(1),
    foundBy: [],
    signals: [],
    pages: [],
  },
  facts: {},
  status: "ready",
  statusReason: null,
  statusAt: ago(2),
  lastActivityAt: ago(2),
  prospect: true,
  userActed: false,
  probablyCold: true,
  probablyColdDays: 21,
  lifecycle: [{ status: "ready", days: 2, current: true }],
  pitched: [],
  latestEntry: null,
  score: 80,
  breakdown: [],
  industries: [],
  fits: [],
  research: { state: "none" },
  evaluations: [],
  flagCounts: {},
  activeFitJobs: [],
  evaluationPending: false,
  evaluationRetryAt: null,
};

/** The client with a lead detail and its empty log. */
function withDetail(fake: ReturnType<typeof fakeClient>, detail: unknown = biffDetail) {
  return {
    ...fake.client,
    leads: {
      ...fake.client.leads,
      ":companyId": {
        $get: mock(async () => reply(200, detail)),
        transitions: { $post: fake.posts },
        log: { $get: mock(async () => reply(200, { items: [], nextCursor: null, entryCount: 0 })) },
      },
    },
  };
}

let user: ReturnType<typeof userEvent.setup>;

const scope = globalThis as { jest?: typeof jest };

beforeEach(() => {
  localStorage.clear();
  jest.useFakeTimers();
  scope.jest = jest;
  user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
});

afterEach(() => {
  delete scope.jest;
  cleanup();
  act(() => {
    jest.runOnlyPendingTimers();
  });
  jest.useRealTimers();
});

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function markBiffContacted() {
  await user.click(within(row("Biff Ltd")).getByRole("button", { name: "Mark contacted" }));
  const dialog = await screen.findByRole("dialog");
  await user.click(await within(dialog).findByRole("checkbox", { name: "DevOps" }));
  await user.click(within(dialog).getByRole("button", { name: "Mark contacted" }));
}

async function openMenu(lead: string) {
  await user.click(within(row(lead)).getByRole("button", { name: /change status|more actions/i }));
  const menu = await screen.findByRole("menu");
  await advance(0);
  return menu;
}

describe("moving leads", () => {
  test("Mark contacted opens the dialog with no service ticked, and it cannot be confirmed with none ticked", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Biff Ltd");
    await user.click(within(row("Biff Ltd")).getByRole("button", { name: "Mark contacted" }));
    const dialog = await screen.findByRole("dialog", { name: "Mark Biff Ltd contacted" });
    const devops = await within(dialog).findByRole("checkbox", { name: "DevOps" });
    expect((devops as HTMLInputElement).checked).toBe(false);
    const confirm = within(dialog).getByRole("button", { name: "Mark contacted" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.click(devops);
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    await user.click(devops);
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
  });

  test("confirming moves the row to Contacted at once, shows the toast, and posts only after 6 s, with the services and expectedFrom", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    expect(inColumn("contacted", "Biff Ltd")).toBe(true);
    expect(inColumn("Ready", "Biff Ltd")).toBe(false);
    expect(within(toasts()).getByText("Biff Ltd marked")).toBeTruthy();
    await advance(UNDO_MS - MARGIN);
    expect(posts).not.toHaveBeenCalled();
    await advance(MARGIN);
    expect(posts).toHaveBeenCalledTimes(1);
    expect(posts.mock.calls[0]?.[0]).toEqual({
      param: { companyId: BIFF },
      json: { to: "contacted", services: ["devops"], expectedFrom: "ready" },
    });
    expect(posts.mock.calls[0]?.[1]).toEqual({ init: { keepalive: true } });
  });

  test("a new lead scored at the cutoff is marked contacted from Ready, and Ready's count drops at once", async () => {
    const scored = card({
      companyId: BIFF,
      name: "Scored Ltd",
      domain: "scored.example",
      status: "new",
      readiness: [{ service: { slug: "devops", name: "DevOps" }, score: 50, disqualified: false }],
    });
    const { client, posts } = fakeClient(undefined, [], [scored]);
    renderBoard(client);
    await screen.findByText("Scored Ltd");
    await user.click(within(row("Scored Ltd")).getByRole("button", { name: "Mark contacted" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("checkbox", { name: "DevOps" }));
    await user.click(within(dialog).getByRole("button", { name: "Mark contacted" }));
    expect(inColumn("contacted", "Scored Ltd")).toBe(true);
    expect(inColumn("Ready", "Scored Ltd")).toBe(false);
    expect(document.querySelector('p[role="status"]')?.textContent).toBe("1 ready");
    await advance(UNDO_MS);
    expect(posts.mock.calls[0]?.[0]).toEqual({
      param: { companyId: BIFF },
      json: { to: "contacted", services: ["devops"], expectedFrom: "new" },
    });
  });

  test("a card found only in another cutoff's cached Ready list does not count against Ready", async () => {
    const otherLead: MovableLead = {
      companyId: HAPPY,
      name: "Other Ltd",
      status: "new",
      prospect: true,
      pitched: [],
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(LEAD_KEYS.ready("", { cutoff: 80, foundBy: [] }), {
      pages: [{ items: [card({ ...otherLead, readiness: [] })], nextCursor: null }],
      pageParams: [undefined],
    });
    const root = createRootRoute({
      component: () => (
        <>
          <LeadsScreen />
          <MoveButton lead={otherLead} to="replied" />
        </>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/leads/$id" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const { client } = fakeClient(undefined, [], [biff]);
    render(providers(client, <RouterProvider router={router} />, queryClient));
    await screen.findByText("Biff Ltd");
    await waitFor(() =>
      expect(document.querySelector('p[role="status"]')?.textContent).toBe("2 ready"),
    );
    await user.click(screen.getByRole("button", { name: "Move" }));
    expect(document.querySelector('p[role="status"]')?.textContent).toBe("2 ready");
  });

  test("Undo within 6 s puts the row back and posts nothing", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    await advance(3000);
    await user.click(within(toasts()).getByRole("button", { name: "Undo" }));
    expect(inColumn("Ready", "Biff Ltd")).toBe(true);
    expect(inColumn("contacted", "Biff Ltd")).toBe(false);
    await advance(UNDO_MS * 2);
    expect(posts).not.toHaveBeenCalled();
  });

  test("a second move posts the first at once", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    await user.click(within(row("Happy Ltd")).getByRole("button", { name: "Disqualify" }));
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1));
    expect(posts.mock.calls[0]?.[0]).toMatchObject({ param: { companyId: BIFF } });
    await user.click(await screen.findByRole("button", { name: "Disqualify" }));
    await advance(UNDO_MS);
    expect(posts).toHaveBeenCalledTimes(2);
    expect(posts.mock.calls[1]?.[0]).toMatchObject({
      param: { companyId: HAPPY },
      json: { to: "disqualified" },
    });
  });

  test("hiding the page posts the pending move with keepalive", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    try {
      await act(async () => setVisibility("hidden"));
      expect(posts).toHaveBeenCalledTimes(1);
      expect(posts.mock.calls[0]?.[1]).toEqual({ init: { keepalive: true } });
      expect(within(toasts()).queryByRole("button", { name: "Undo" })).toBeNull();
    } finally {
      setVisibility("visible");
    }
  });

  test("hiding then closing the page posts once", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    try {
      await act(async () => {
        setVisibility("hidden");
        window.dispatchEvent(new Event("pagehide"));
      });
      await advance(UNDO_MS);
      expect(posts).toHaveBeenCalledTimes(1);
    } finally {
      setVisibility("visible");
    }
  });

  test("the second of two quick moves is sent only after the first is answered", async () => {
    let answer: (r: Reply) => void = () => {};
    let calls = 0;
    const { client, posts } = fakeClient(() => {
      calls += 1;
      return calls === 1
        ? new Promise<Reply>((resolve) => {
            answer = resolve;
          })
        : Promise.resolve(reply(201, {}));
    });
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    await user.click(within(row("Happy Ltd")).getByRole("button", { name: "Disqualify" }));
    await user.click(await screen.findByRole("button", { name: "Disqualify" }));
    await advance(UNDO_MS);
    expect(posts).toHaveBeenCalledTimes(1);
    await act(async () => answer(reply(201, {})));
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(2));
    expect(posts.mock.calls[1]?.[0]).toMatchObject({ param: { companyId: HAPPY } });
  });

  test("a failed first move keeps the held second move shown, and its Undo keeps the failure undone", async () => {
    let answer: (r: Reply) => void = () => {};
    const { client } = fakeClient(
      () =>
        new Promise<Reply>((resolve) => {
          answer = resolve;
        }),
    );
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    await user.click(within(row("Happy Ltd")).getByRole("button", { name: "Disqualify" }));
    await user.click(await screen.findByRole("button", { name: "Disqualify" }));
    await act(async () => answer(reply(500, { error: "internal" })));
    expect(await within(toasts()).findByText("Could not move Biff Ltd.")).toBeTruthy();
    expect(inColumn("Ready", "Biff Ltd")).toBe(true);
    expect(inColumn("Ready", "Happy Ltd")).toBe(false);
    await user.click(within(toasts()).getByRole("button", { name: "Undo" }));
    expect(inColumn("Ready", "Happy Ltd")).toBe(true);
    expect(inColumn("Ready", "Biff Ltd")).toBe(true);
    expect(inColumn("contacted", "Biff Ltd")).toBe(false);
  });

  test("a move from the lead detail shows in its cached status at once and Undo restores it", async () => {
    const made = fakeClient();
    const { posts } = made;
    const fake = withDetail(made);
    const root = createRootRoute({
      component: () => (
        <>
          <MoveButton lead={biffLead} to="replied" />
          <LeadView id={BIFF} />
        </>
      ),
    });
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    render(providers(fake, <RouterProvider router={router} />));
    const header = within(await screen.findByRole("region", { name: "Lead header" }));
    expect(header.getByText("ready")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Move" }));
    expect(header.getByText("replied")).toBeTruthy();
    await user.click(within(toasts()).getByRole("button", { name: "Undo" }));
    expect(header.getByText("ready")).toBeTruthy();
    await advance(UNDO_MS * 2);
    expect(posts).not.toHaveBeenCalled();
  });

  test("clicking an in-talks card's status chip opens the status menu", async () => {
    const { client } = fakeClient();
    client.leads["in-talks"].$get = mock(async () =>
      reply(200, { items: [bernard], nextCursor: null }),
    );
    renderBoard(client);
    await screen.findByText("Bernard Ltd");
    await user.click(within(row("Bernard Ltd")).getByRole("button", { name: /change status/i }));
    const menu = await screen.findByRole("menu");
    await advance(0);
    expect(within(menu).getByRole("menuitem", { name: "won" })).toBeTruthy();
  });

  test("the more button opens the same status menu", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Charley Ltd");
    await user.click(within(row("Charley Ltd")).getByRole("button", { name: /more actions/i }));
    const menu = await screen.findByRole("menu");
    await advance(0);
    expect(within(menu).getByRole("menuitem", { name: "do not contact" })).toBeTruthy();
  });

  test("a status conflict restores the row and says the lead changed elsewhere", async () => {
    const { client } = fakeClient(async () =>
      reply(409, { error: "status_conflict", status: "talking" }),
    );
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    await advance(UNDO_MS);
    expect(
      await within(toasts()).findByText("Biff Ltd changed elsewhere; nothing was moved."),
    ).toBeTruthy();
    expect(inColumn("Ready", "Biff Ltd")).toBe(true);
    expect(inColumn("contacted", "Biff Ltd")).toBe(false);
  });

  test("a no-change answer counts as done and says nothing", async () => {
    const { client } = fakeClient(async () => reply(409, { error: "no_change" }));
    renderBoard(client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    await user.click(within(menu).getByRole("menuitem", { name: "ready" }));
    const dialog = await screen.findByRole("dialog", { name: "Re-qualify this lead?" });
    await user.click(within(dialog).getByRole("button", { name: "Re-qualify" }));
    await advance(UNDO_MS);
    await waitFor(() =>
      expect(within(toasts()).queryByText(/Charley Ltd/)?.textContent).toBeUndefined(),
    );
    expect(screen.queryByText(/changed elsewhere|Could not move/)).toBeNull();
  });

  test("a failed request restores the row and says it could not be moved", async () => {
    const { client } = fakeClient(async () => reply(500, { error: "internal" }));
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    await advance(UNDO_MS);
    expect(await within(toasts()).findByText("Could not move Biff Ltd.")).toBeTruthy();
    expect(inColumn("Ready", "Biff Ltd")).toBe(true);
  });

  test("won ticks the pitched services and can be confirmed with none", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    await user.click(within(menu).getByRole("menuitem", { name: "won" }));
    const dialog = await screen.findByRole("dialog", { name: "Mark Charley Ltd won" });
    const pitched = await within(dialog).findByRole("checkbox", { name: "Data sovereignty" });
    await advance(0);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect((pitched as HTMLInputElement).checked).toBe(true);
    const devops = within(dialog).getByRole("checkbox", { name: "DevOps" });
    expect((devops as HTMLInputElement).checked).toBe(false);
    await user.click(pitched);
    await user.click(within(dialog).getByRole("button", { name: "Mark won" }));
    await advance(UNDO_MS);
    expect(posts.mock.calls[0]?.[0]).toEqual({
      param: { companyId: CHARLEY },
      json: { to: "won", services: [], expectedFrom: "contacted" },
    });
  });

  test("disqualify offers an optional reason and sends it", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await user.click(within(row("Biff Ltd")).getByRole("button", { name: "Disqualify" }));
    const dialog = await screen.findByRole("dialog", { name: "Disqualify Biff Ltd" });
    await user.type(within(dialog).getByRole("textbox", { name: /reason/i }), "Builds in house");
    await user.click(within(dialog).getByRole("button", { name: "Disqualify" }));
    expect(inColumn("Ready", "Biff Ltd")).toBe(false);
    await advance(UNDO_MS);
    expect(posts.mock.calls[0]?.[0]).toEqual({
      param: { companyId: BIFF },
      json: { to: "disqualified", services: [], reason: "Builds in house", expectedFrom: "ready" },
    });
  });

  test("do not contact asks to confirm, posts at once and shows no undo", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    await user.click(within(menu).getByRole("menuitem", { name: "do not contact" }));
    const dialog = await screen.findByRole("dialog", { name: "Do not contact Charley Ltd?" });
    expect(posts).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Do not contact" }));
    expect(inColumn("contacted", "Charley Ltd")).toBe(false);
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1));
    expect(posts.mock.calls[0]?.[0]).toEqual({
      param: { companyId: CHARLEY },
      json: { to: "do_not_contact", services: [], expectedFrom: "contacted" },
    });
    expect(within(toasts()).queryByRole("button", { name: "Undo" })).toBeNull();
  });

  test("moving a lead that is not a prospect back to ready asks to re-qualify it, and cancelling moves nothing", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    await user.click(within(menu).getByRole("menuitem", { name: "ready" }));
    const dialog = await screen.findByRole("dialog", { name: "Re-qualify this lead?" });
    expect(within(dialog).getByText("It moves to ready. Its history is kept.")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(inColumn("contacted", "Charley Ltd")).toBe(true);
    await advance(UNDO_MS * 2);
    expect(posts).not.toHaveBeenCalled();
  });

  test("confirming the re-qualify moves the lead to Ready and sends the move", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    await user.click(within(menu).getByRole("menuitem", { name: "ready" }));
    const dialog = await screen.findByRole("dialog", { name: "Re-qualify this lead?" });
    await user.click(within(dialog).getByRole("button", { name: "Re-qualify" }));
    expect(inColumn("Ready", "Charley Ltd")).toBe(true);
    await advance(UNDO_MS);
    expect(posts.mock.calls[0]?.[0]).toEqual({
      param: { companyId: CHARLEY },
      json: { to: "ready", services: [], expectedFrom: "contacted" },
    });
  });

  test("a prospect moves back to ready without a dialog", async () => {
    const { client, posts } = fakeClient();
    render(providers(client, <MoveButton lead={{ ...biffLead, status: "cold" }} to="ready" />));
    await user.click(screen.getByRole("button", { name: "Move" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await advance(UNDO_MS);
    expect(posts.mock.calls[0]?.[0]).toMatchObject({ json: { to: "ready", expectedFrom: "cold" } });
  });

  test("replied moves without a dialog", async () => {
    const { client, posts } = fakeClient();
    renderBoard(client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    await user.click(within(menu).getByRole("menuitem", { name: "replied" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(inColumn("In talks", "Charley Ltd")).toBe(true);
    await advance(UNDO_MS);
    expect(posts.mock.calls[0]?.[0]).toMatchObject({
      json: { to: "replied", services: [], expectedFrom: "contacted" },
    });
  });

  test("the status menu offers every state but the current one and new", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    const items = within(menu)
      .getAllByRole("menuitem")
      .map((i) => i.textContent);
    expect(items).toEqual([
      "ready",
      "contacted again",
      "replied",
      "talking",
      "won",
      "lost",
      "cold",
      "disqualified",
      "do not contact",
    ]);
  });

  test("after a move, focus is on the moved card in its new column", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    await advance(0);
    expect(row("Biff Ltd").contains(document.activeElement)).toBe(true);
    expect(within(column("contacted")).getByText("Biff Ltd")).toBeTruthy();
  });

  test("after a move from the menu, focus follows the card", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    await user.click(within(menu).getByRole("menuitem", { name: "replied" }));
    await advance(0);
    expect(within(column("In talks")).getByText("Charley Ltd")).toBeTruthy();
    expect(row("Charley Ltd").contains(document.activeElement)).toBe(true);
  });

  test("after a move off the board, focus is on the heading of the list it left", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Biff Ltd");
    await user.click(within(row("Biff Ltd")).getByRole("button", { name: "Disqualify" }));
    await user.click(await screen.findByRole("button", { name: "Disqualify" }));
    await advance(0);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Ready" }));
  });

  test("after Undo, focus is back on the restored card", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    await user.click(within(toasts()).getByRole("button", { name: "Undo" }));
    await advance(0);
    expect(within(column("Ready")).getByText("Biff Ltd")).toBeTruthy();
    expect(row("Biff Ltd").contains(document.activeElement)).toBe(true);
  });

  test("a move from Older shows the card in its new column at once", async () => {
    const lindaLead: MovableLead = {
      companyId: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c04",
      name: "Linda Ltd",
      status: "won",
      prospect: false,
      pitched: [],
    };
    const linda = card({ ...lindaLead });
    const root = createRootRoute({
      component: () => (
        <>
          <LeadsScreen />
          <MoveButton lead={lindaLead} to="talking" />
        </>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/leads/$id" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    render(providers(fakeClient(undefined, [linda]).client, <RouterProvider router={router} />));
    await screen.findByText("Linda Ltd");
    await user.click(screen.getByRole("button", { name: "Move" }));
    expect(inColumn("In talks", "Linda Ltd")).toBe(true);
    expect(screen.getAllByText("Linda Ltd")).toHaveLength(1);
  });

  test("the column counts follow a move at once", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Biff Ltd");
    await waitFor(() => expect(within(column("contacted")).getByText("1")).toBeTruthy());
    await markBiffContacted();
    expect(within(column("contacted")).getByText("2")).toBeTruthy();
    expect(within(column("Ready")).getByText("1 ready")).toBeTruthy();
  });

  test("lists do not refetch while a move is being sent", async () => {
    let answer: (r: Reply) => void = () => {};
    const { client } = fakeClient(
      () =>
        new Promise<Reply>((resolve) => {
          answer = resolve;
        }),
    );
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    const gets = client.leads.ready.$get;
    await markBiffContacted();
    await advance(UNDO_MS);
    const before = gets.mock.calls.length;
    await advance(20_000);
    expect(gets.mock.calls.length).toBe(before);
    await act(async () => answer(reply(201, {})));
    await waitFor(() => expect(gets.mock.calls.length).toBeGreaterThan(before));
  });

  test("None of these cannot be unticked once nothing is ticked", async () => {
    renderBoard(fakeClient().client);
    await screen.findByText("Charley Ltd");
    const menu = await openMenu("Charley Ltd");
    await user.click(within(menu).getByRole("menuitem", { name: "won" }));
    const dialog = await screen.findByRole("dialog");
    const none = within(dialog).getByRole("checkbox", { name: "None of these" });
    expect((none as HTMLInputElement).disabled).toBe(false);
    await user.click(none);
    expect((none as HTMLInputElement).checked).toBe(true);
    expect((none as HTMLInputElement).disabled).toBe(true);
  });

  test("lists do not refetch while a move is pending", async () => {
    const { client } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    const gets = client.leads.ready.$get;
    await advance(10_000);
    const before = gets.mock.calls.length;
    await markBiffContacted();
    await advance(UNDO_MS - MARGIN);
    expect(gets.mock.calls.length).toBe(before);
    await advance(MARGIN);
    await waitFor(() => expect(gets.mock.calls.length).toBeGreaterThan(before));
  });
});

/** Shows `children` until the Toggle button hides them, and again on the next click. */
function Toggle({ children, start = true }: { children: ReactNode; start?: boolean }) {
  const [shown, setShown] = useState(start);
  return (
    <>
      <button type="button" onClick={() => setShown((v) => !v)}>
        Toggle
      </button>
      {shown && children}
    </>
  );
}

function renderWith(fake: object, component: () => ReactNode) {
  const root = createRootRoute({ component });
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: "/leads/$id" })]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(providers(fake, <RouterProvider router={router} />));
}

describe("a held move over fresh data", () => {
  test("the Lead page opened during the hold shows the new status", async () => {
    const made = fakeClient();
    renderWith(withDetail(made), () => (
      <>
        <MoveButton lead={biffLead} to="replied" />
        <Toggle start={false}>
          <LeadView id={BIFF} />
        </Toggle>
      </>
    ));
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await user.click(screen.getByRole("button", { name: "Toggle" }));
    const header = within(await screen.findByRole("region", { name: "Lead header" }));
    expect(header.getByText("replied")).toBeTruthy();
    expect(header.queryByText("ready")).toBeNull();
    expect(made.posts).not.toHaveBeenCalled();
  });

  test("leaving Leads and coming back during the hold keeps the card and the counts moved", async () => {
    const { client } = fakeClient();
    renderWith(client, () => (
      <Toggle>
        <LeadsScreen />
      </Toggle>
    ));
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    const gets = client.leads.ready.$get.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Toggle" }));
    await user.click(screen.getByRole("button", { name: "Toggle" }));
    await waitFor(() => expect(client.leads.ready.$get.mock.calls.length).toBeGreaterThan(gets));
    await advance(0);
    expect(inColumn("contacted", "Biff Ltd")).toBe(true);
    expect(inColumn("Ready", "Biff Ltd")).toBe(false);
    expect(within(column("contacted")).getByText("2")).toBeTruthy();
    expect(within(column("Ready")).getByText("1 ready")).toBeTruthy();
  });

  test("a search typed during the hold shows the card where it moved", async () => {
    const { client } = fakeClient();
    renderBoard(client);
    await screen.findByText("Biff Ltd");
    await markBiffContacted();
    const gets = client.leads.ready.$get.mock.calls.length;
    await user.type(screen.getByRole("searchbox", { name: "Search leads" }), "ltd");
    await advance(300);
    await waitFor(() => expect(client.leads.ready.$get.mock.calls.length).toBeGreaterThan(gets));
    await advance(0);
    expect(inColumn("contacted", "Biff Ltd")).toBe(true);
    expect(inColumn("Ready", "Biff Ltd")).toBe(false);
  });
});
