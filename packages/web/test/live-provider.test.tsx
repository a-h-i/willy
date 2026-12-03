import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { focusManager, QueryClient, useQuery } from "@tanstack/react-query";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { BEAT_MISSING_AFTER_MS, LIVE } from "@willy/shared";
import { type ReactNode, useState } from "react";
import { createClient } from "../src/api";
import { AuthGate } from "../src/auth/auth-gate";
import { useSignOut } from "../src/auth/use-auth";
import { LiveProvider } from "../src/live/provider";
import { LiveStatus } from "../src/live/status";
import { useLiveSubject } from "../src/live/subscriptions";
import { authStatus, renderWithClient } from "./helpers";
import { fakeLive } from "./live-helpers";

const HOUR = 3_600_000;
const WS_URL = "ws://127.0.0.1:55437";

type TokenReply = { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;

/** A fetch for the real API client: a signed-in session, sign-out, and `POST /live/token` as `token` answers. */
function fakeApi(token: () => TokenReply = liveToken) {
  const api = { mints: 0, signedIn: true };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const { pathname } = new URL(href);
    if (pathname === "/auth/status") {
      return json(200, authStatus(api.signedIn ? {} : { user: null }));
    }
    if (pathname === "/auth/logout" && method === "POST") {
      api.signedIn = false;
      return json(200, {});
    }
    if (pathname === "/live/token" && method === "POST") {
      api.mints++;
      const { status, body } = await token();
      return json(status, body);
    }
    return json(404, {});
  };
  return { api, client: createClient(fetch) };
}

function liveToken() {
  return {
    status: 200,
    body: { live: true, url: WS_URL, expiresAt: new Date(Date.now() + 24 * HOUR).toISOString() },
  };
}

let probeReads = 0;

/** An active query whose every fetch is counted. */
function Probe() {
  useQuery({ queryKey: ["probe"], queryFn: async () => ++probeReads });
  return null;
}

function SignOut() {
  const signOut = useSignOut();
  return (
    <button type="button" onClick={() => void signOut()}>
      Sign out
    </button>
  );
}

function render(
  live: ReturnType<typeof fakeLive>,
  client: ReturnType<typeof createClient>,
  children?: ReactNode,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithClient(
    <AuthGate>
      <LiveProvider connect={live.connect}>
        <LiveStatus />
        <Probe />
        <SignOut />
        {children}
      </LiveProvider>
    </AuthGate>,
    client,
    queryClient,
  );
}

const advance = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

/** Lets pending promises (mints, connects, renders) run without moving the clock. */
async function settle() {
  for (let i = 0; i < 10; i++) await act(async () => {});
}

const statusText = () => document.querySelector("[data-live-state]")?.textContent;
const announced = () => screen.getByRole("status").textContent;

let visibility: DocumentVisibilityState = "visible";
function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
}

const scope = globalThis as { jest?: typeof jest };

beforeEach(() => {
  probeReads = 0;
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  jest.useFakeTimers();
  scope.jest = jest;
  jest.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete scope.jest;
  cleanup();
  act(() => {
    jest.runOnlyPendingTimers();
  });
  jest.useRealTimers();
  focusManager.setFocused(undefined);
});

/** Renders signed in and waits until the first connection is live. */
async function connected(children?: ReactNode, token?: () => TokenReply) {
  const live = fakeLive();
  const { api, client } = fakeApi(token);
  render(live, client, children);
  await waitFor(() => expect(statusText()).toBe("Live"));
  return { live, api };
}

describe("live connection", () => {
  test("a visible signed-in tab mints a token and connects", async () => {
    const { live, api } = await connected();
    expect(api.mints).toBe(1);
    expect(live.open.map((c) => c.url)).toEqual([WS_URL]);
    expect(live.current?.subjects).toContain(LIVE.resync);
  });

  test("a second connect within the token's life does not mint again", async () => {
    const { live, api } = await connected();
    live.current?.drop();
    await waitFor(() => expect(statusText()).toBe("Reconnecting…"));
    await advance(1_000);
    await waitFor(() => expect(live.open).toHaveLength(1));
    expect(live.connections).toHaveLength(2);
    expect(api.mints).toBe(1);
  });

  test("a connection closed at expiry re-mints and reconnects, then resyncs", async () => {
    const { live, api } = await connected();
    const readsBefore = probeReads;
    jest.setSystemTime(Date.now() + 23.5 * HOUR);
    live.current?.drop();
    await waitFor(() => expect(statusText()).toBe("Reconnecting…"));
    await advance(1_000);
    await waitFor(() => expect(statusText()).toBe("Live"));
    expect(api.mints).toBe(2);
    expect(live.connections).toHaveLength(2);
    await waitFor(() => expect(probeReads).toBe(readsBefore + 1));
  });

  test("a connect that fails twice in a row re-mints for the third attempt", async () => {
    const live = fakeLive();
    live.refuseNext(2);
    const { api, client } = fakeApi();
    render(live, client);
    await waitFor(() => expect(live.attempts).toBe(1));
    expect(api.mints).toBe(1);

    await advance(1_000);
    await waitFor(() => expect(live.attempts).toBe(2));
    expect(api.mints).toBe(1);

    await advance(2_000);
    await waitFor(() => expect(statusText()).toBe("Live"));
    expect(api.mints).toBe(2);
  });

  test.each([
    [0, 700],
    [1, 1_300],
  ])(
    "a reconnect after a drop waits 1 second spread 30 percent either way (roll %d)",
    async (roll, ms) => {
      const { live } = await connected();
      jest.spyOn(Math, "random").mockReturnValue(roll);
      live.current?.drop();
      await settle();
      const before = live.attempts;
      await advance(ms - 1);
      await settle();
      expect(live.attempts).toBe(before);
      await advance(1);
      await settle();
      expect(live.attempts).toBe(before + 1);
    },
  );

  test("reconnects back off 1, 2, 4 seconds and start again at 1 after a success", async () => {
    const { live } = await connected();
    const attemptAfter = async (ms: number) => {
      const before = live.attempts;
      await advance(ms - 1);
      await settle();
      expect(live.attempts).toBe(before);
      await advance(1);
      await settle();
      expect(live.attempts).toBe(before + 1);
    };

    live.refuseNext(2);
    live.current?.drop();
    await settle();
    await attemptAfter(1_000);
    await attemptAfter(2_000);
    await attemptAfter(4_000);
    expect(statusText()).toBe("Live");

    live.current?.drop();
    await settle();
    expect(statusText()).toBe("Reconnecting…");
    await attemptAfter(1_000);
    expect(statusText()).toBe("Live");
  });

  test("the rail shows Reconnecting… and Not live after 30 seconds", async () => {
    const { live } = await connected();
    live.refuse(true);
    live.current?.drop();
    await waitFor(() => expect(statusText()).toBe("Reconnecting…"));
    await advance(29_000);
    expect(statusText()).toBe("Reconnecting…");
    await advance(1_000);
    expect(statusText()).toBe("Not live — updates when you return to the tab");

    live.refuse(false);
    await advance(30_000);
    await waitFor(() => expect(statusText()).toBe("Live"));
  });

  test("the status announces Not live and its return, not each reconnect", async () => {
    const { live } = await connected();
    expect(announced()).toBe("");

    live.current?.drop();
    await settle();
    expect(statusText()).toBe("Reconnecting…");
    await advance(1_000);
    await settle();
    expect(statusText()).toBe("Live");
    expect(announced()).toBe("");

    live.refuse(true);
    live.current?.drop();
    await settle();
    await advance(30_000);
    await settle();
    expect(announced()).toBe("Not live — updates when you return to the tab");

    live.refuse(false);
    await advance(30_000);
    await settle();
    expect(statusText()).toBe("Live");
    expect(announced()).toBe("Live");
  });

  test("live false shows Not live and never connects", async () => {
    const live = fakeLive();
    const { api, client } = fakeApi(() => ({ status: 200, body: { live: false } }));
    render(live, client);
    await waitFor(() => expect(statusText()).toBe("Not live — updates when you return to the tab"));
    await advance(60_000);
    expect(live.connections).toHaveLength(0);
    expect(api.mints).toBe(1);
  });

  test("a 401 from the token route signs out", async () => {
    const live = fakeLive();
    const { api, client } = fakeApi(() => {
      api.signedIn = false;
      return { status: 401, body: { error: "unauthorized" } };
    });
    render(live, client);
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
    await advance(60_000);
    expect(live.connections).toHaveLength(0);
    expect(api.mints).toBe(1);
  });

  test("a hidden tab closes its connection and a visible one reconnects and resyncs", async () => {
    const { live, api } = await connected();
    await advance(2_000);
    const readsBefore = probeReads;

    setVisibility("hidden");
    expect(live.open).toHaveLength(0);

    setVisibility("visible");
    await waitFor(() => expect(live.open).toHaveLength(1));
    await waitFor(() => expect(statusText()).toBe("Live"));
    expect(api.mints).toBe(1);
    await waitFor(() => expect(probeReads).toBe(readsBefore + 1));
  });

  test("a hidden tab coming back fetches once", async () => {
    const { live } = await connected();
    await advance(2_000);
    await settle();
    const readsBefore = probeReads;

    setVisibility("hidden");
    setVisibility("visible");
    await settle();
    expect(live.open).toHaveLength(1);
    await advance(5_000);
    await settle();
    expect(probeReads).toBe(readsBefore + 1);
  });

  test("sign-out closes the connection", async () => {
    const { live } = await connected();
    act(() => screen.getByRole("button", { name: "Sign out" }).click());
    await waitFor(() => expect(live.open).toHaveLength(0));
  });

  test("two views of one subject subscribe once and the last unmount unsubscribes", async () => {
    const seen: unknown[] = [];
    const { live } = await connected(<LeadsViews seen={seen} />);
    const leadsSubs = () => live.current?.subjects.filter((s) => s === LIVE.leads).length;
    expect(leadsSubs()).toBe(1);

    live.deliver(LIVE.leads, { asOf: "2026-12-03T10:00:00.000Z", data: null });
    expect(seen).toEqual([
      ["first", { asOf: "2026-12-03T10:00:00.000Z", data: null }],
      ["second", { asOf: "2026-12-03T10:00:00.000Z", data: null }],
    ]);

    act(() => showViews(1));
    expect(leadsSubs()).toBe(1);
    act(() => showViews(0));
    expect(leadsSubs()).toBe(0);
  });

  test("subscriptions come back after a reconnect", async () => {
    const { live } = await connected(
      <SubjectView subject={LIVE.lead("c1")} onMessage={() => {}} />,
    );
    const first = live.current;
    first?.drop();
    await waitFor(() => expect(statusText()).toBe("Reconnecting…"));
    await advance(1_000);
    await waitFor(() => expect(live.open).toHaveLength(1));
    expect(live.current).not.toBe(first);
    expect([...(live.current?.subjects ?? [])].sort()).toEqual(
      [LIVE.beat, LIVE.lead("c1"), LIVE.resync].sort(),
    );
  });

  test("a tab returning while NATS is down refetches once", async () => {
    const { live } = await connected();
    await advance(2_000);
    await settle();
    const readsBefore = probeReads;

    setVisibility("hidden");
    live.refuse(true);
    setVisibility("visible");
    await settle();
    await advance(31_000);
    await settle();
    expect(statusText()).toContain("Not live");
    expect(probeReads).toBe(readsBefore + 1);
  });

  test("a tab returning to a server that is no longer live refetches once", async () => {
    let live = true;
    const { live: conns } = await connected(undefined, () =>
      live ? liveToken() : { status: 200, body: { live: false } },
    );
    await advance(2_000);
    await settle();
    const readsBefore = probeReads;

    setVisibility("hidden");
    live = false;
    jest.setSystemTime(Date.now() + 23.5 * HOUR);
    setVisibility("visible");
    await settle();
    await advance(60_000);
    await settle();
    expect(conns.open).toHaveLength(0);
    expect(statusText()).toContain("Not live");
    expect(probeReads).toBe(readsBefore + 1);
  });

  test("focus refetches only while not live", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const live = fakeLive();
    const { client } = fakeApi(async () => {
      await gate;
      return liveToken();
    });
    render(live, client);
    await waitFor(() => expect(probeReads).toBe(1));
    expect(statusText()).toBe("Reconnecting…");

    const refocus = () =>
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
    refocus();
    await waitFor(() => expect(probeReads).toBe(2));

    release();
    await waitFor(() => expect(statusText()).toBe("Live"));
    await advance(2_000);
    const readsLive = probeReads;
    refocus();
    await advance(100);
    expect(probeReads).toBe(readsLive);
  });

  test("a missing beat shows Not live and brings focus refetch back, and a beat returns Live", async () => {
    const { live } = await connected();
    await advance(2_000);
    await advance(BEAT_MISSING_AFTER_MS - 3_000);
    live.deliver(LIVE.beat, null);
    await advance(BEAT_MISSING_AFTER_MS - 1_000);
    expect(statusText()).toBe("Live");

    await advance(1_000);
    expect(statusText()).toContain("Not live");
    expect(live.open).toHaveLength(1);
    const refocus = () =>
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
    const before = probeReads;
    refocus();
    await waitFor(() => expect(probeReads).toBe(before + 1));

    live.deliver(LIVE.beat, null);
    await waitFor(() => expect(statusText()).toBe("Live"));
    await advance(2_000);
    const reads = probeReads;
    refocus();
    await advance(100);
    expect(probeReads).toBe(reads);
  });

  test("a connection that stops answering when the beat goes missing is closed and reconnected", async () => {
    const { live } = await connected();
    const stalled = live.current;
    if (stalled) stalled.answers = false;
    await advance(BEAT_MISSING_AFTER_MS);
    await settle();
    expect(live.open).toHaveLength(0);
    await advance(1_000);
    await settle();
    expect(live.open).toHaveLength(1);
  });

  test("a connection that still answers stays open when the beat goes missing", async () => {
    const { live } = await connected();
    await advance(BEAT_MISSING_AFTER_MS);
    await settle();
    expect(live.open).toHaveLength(1);
  });

  test("resync invalidates each active query at most once in 2 seconds", async () => {
    const { live } = await connected();
    await waitFor(() => expect(probeReads).toBe(2));

    live.deliver(LIVE.resync, null);
    await advance(500);
    live.deliver(LIVE.resync, null);
    await advance(500);
    expect(probeReads).toBe(2);

    await advance(1_000);
    await waitFor(() => expect(probeReads).toBe(3));
    await advance(5_000);
    expect(probeReads).toBe(3);
  });
});

function SubjectView({
  subject,
  onMessage,
}: {
  subject: string;
  onMessage: (envelope: unknown) => void;
}) {
  useLiveSubject(subject, onMessage);
  return null;
}

const VIEW_NAMES = ["first", "second"];
let showViews: (count: number) => void = () => {};

/** Up to two views following `willy.leads`, each recording what it receives under its name. */
function LeadsViews({ seen }: { seen: unknown[] }) {
  const [count, setCount] = useState(2);
  showViews = setCount;
  return VIEW_NAMES.slice(0, count).map((name) => (
    <SubjectView key={name} subject={LIVE.leads} onMessage={(e) => seen.push([name, e])} />
  ));
}
