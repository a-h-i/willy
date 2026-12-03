import { describe, expect, mock, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import type { ReactElement } from "react";
import { type Live, LiveContext } from "../src/live/subscriptions";
import { Workers } from "../src/system/workers";
import { renderWithClient, reply } from "./helpers";
import { liveHub } from "./live-helpers";

type Prompt = { task: string; version: string; template: string };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
let seq = 0;
type Lane = { lane: string; limit: number; capabilities: string[] };
const lanes: Lane[] = [
  { lane: "deterministic", limit: 10, capabilities: ["browser", "net"] },
  { lane: "local_llm", limit: 1, capabilities: ["llm:qualify"] },
  { lane: "remote_llm", limit: 0, capabilities: [] },
  { lane: "metered_api", limit: 4, capabilities: ["search"] },
];
const session = (
  over: {
    instance?: string;
    buildVersion?: string;
    protocolVersion?: number;
    createdAt?: string;
    lastHeartbeatAt?: string;
    running?: number;
    lanes?: Lane[];
    prompts?: Prompt[];
  } = {},
) => ({
  id: `7a2d3c1f-2e7b-4b8f-8b66-1e1d3a5c9b${String(++seq).padStart(2, "0")}`,
  instance: "loman-host:4242",
  buildVersion: "0.1.0",
  protocolVersion: 2,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastHeartbeatAt: ago(30_000),
  lanes: [{ lane: "deterministic", limit: 10, capabilities: ["browser"] }] as Lane[],
  prompts: [] as Prompt[],
  running: 0,
  ...over,
});
const worker = (
  name: string,
  over: {
    lastSeenAt?: string | null;
    revokedAt?: string | null;
    active?: boolean;
    sessions?: ReturnType<typeof session>[];
  } = {},
) => ({
  id: `6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a${String(++seq).padStart(2, "0")}`,
  name,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: ago(60_000) as string | null,
  active: true,
  revokedAt: null as string | null,
  sessions: [session()],
  ...over,
});

const inRouter = (ui: ReactElement, client: object, live?: Live) => {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => ui }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const routed = <RouterProvider router={router} />;
  renderWithClient(
    live ? <LiveContext.Provider value={live}>{routed}</LiveContext.Provider> : routed,
    client,
  );
  return router;
};

const render = (workers: object[], extra: object = {}) =>
  inRouter(<Workers />, { workers: { $get: mock(async () => reply(200, workers)), ...extra } });

const section = (name: string) => screen.getByRole("region", { name });

describe("workers sections", () => {
  test("fresh workers are active; revoked and stale ones are inactive", async () => {
    render([
      worker("fresh-loft"),
      worker("revoked-loman", { revokedAt: "2026-02-01T00:00:00.000Z", active: false }),
      worker("stale-biff", { lastSeenAt: ago(11 * 60_000), active: false }),
      worker("never-happy", { lastSeenAt: null, active: false }),
    ]);

    await screen.findByText("fresh-loft");
    const active = within(section("Active"));
    const inactive = within(section("Inactive"));
    expect(active.getByText("fresh-loft")).toBeTruthy();
    expect(active.queryByText("revoked-loman")).toBeNull();
    expect(active.queryByText("stale-biff")).toBeNull();
    expect(inactive.getByText("revoked-loman")).toBeTruthy();
    expect(inactive.getByText("stale-biff")).toBeTruthy();
    expect(inactive.getByText("never-happy")).toBeTruthy();
  });

  test("a worker whose active flag turns false in a payload moves to Inactive", async () => {
    const w = worker("fresh-loft");
    const hub = liveHub();
    const list = mock(async () => reply(200, [w]));
    inRouter(<Workers />, { workers: { $get: list } }, hub.value);

    await waitFor(() => expect(within(section("Active")).getByText("fresh-loft")).toBeTruthy());
    await hub.deliver(LIVE.workers, {
      asOf: new Date().toISOString(),
      data: [{ ...w, active: false }],
    });

    await waitFor(() => expect(within(section("Inactive")).getByText("fresh-loft")).toBeTruthy());
    expect(within(section("Active")).queryByText("fresh-loft")).toBeNull();
  });

  test("an empty section says so", async () => {
    render([worker("fresh-loft")]);

    await screen.findByText("fresh-loft");
    expect(within(section("Inactive")).getByText("No inactive workers")).toBeTruthy();
    expect(within(section("Active")).queryByText("No active workers")).toBeNull();
  });

  test("the status line shows last seen and the revoked date", async () => {
    render([
      worker("revoked-loman", {
        sessions: [],
        revokedAt: "2026-02-01T00:00:00.000Z",
        active: false,
      }),
    ]);

    expect(await screen.findByText(/Last seen 1m ago/)).toBeTruthy();
    expect(screen.getByText(/Revoked 2026-02-01/)).toBeTruthy();
  });

  test("no create form or token box is rendered", async () => {
    render([worker("fresh-loft")]);

    await screen.findByText("fresh-loft");
    expect(screen.queryByRole("button", { name: "Create worker" })).toBeNull();
    expect(screen.queryByLabelText("Worker name")).toBeNull();
    expect(screen.queryByLabelText("Worker token")).toBeNull();
  });
});

describe("worker card accordion", () => {
  test("is collapsed by default and expands to capabilities and prompts", async () => {
    const withPrompt = worker("fresh-loft", {
      sessions: [
        session({
          prompts: [{ task: "qualify", version: "qualify-v2", template: "Judge {{guidance}}" }],
        }),
      ],
    });
    render([withPrompt]);
    const user = userEvent.setup();

    const header = await screen.findByRole("button", { name: /^fresh-loft/ });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Judge {{guidance}}")).toBeNull();
    expect(screen.queryByText("browser")).toBeNull();

    await user.click(header);

    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("browser")).toBeTruthy();
    expect(screen.getByText("qualify · qualify-v2")).toBeTruthy();
    const pre = screen.getByText("Judge {{guidance}}");
    expect(pre.tagName).toBe("PRE");
    expect(screen.queryAllByRole("textbox")).toEqual([]);

    await user.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Judge {{guidance}}")).toBeNull();
  });

  test("a token with no live session expands to No live sessions", async () => {
    render([worker("stale-biff", { sessions: [], active: false })]);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: /^stale-biff/ }));

    expect(screen.getByText("No live sessions")).toBeTruthy();
  });

  test("a session that reports no prompts shows no base prompts line", async () => {
    render([worker("fresh-loft")]);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: /^fresh-loft/ }));

    expect(screen.getByText("loman-host:4242")).toBeTruthy();
    expect(screen.queryByText(/base prompts/i)).toBeNull();
  });
});

describe("worker sessions", () => {
  const expand = async (...workers: object[]) => {
    render(workers);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^fresh-loft/ }));
  };

  test("the header counts active and inactive tokens", async () => {
    render([
      worker("fresh-loft"),
      worker("stale-biff", { sessions: [], active: false }),
      worker("never-happy", { sessions: [], lastSeenAt: null, active: false }),
    ]);

    expect(await screen.findByText("1 active · 2 inactive")).toBeTruthy();
  });

  test("the card header shows 1 session and 3 sessions", async () => {
    render([
      worker("fresh-loft"),
      worker("busy-happy", { sessions: [session(), session(), session()] }),
    ]);

    expect(await screen.findByRole("button", { name: /^fresh-loft.*1 session$/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^busy-happy.*3 sessions$/ })).toBeTruthy();
  });

  test("a token with no session shows when it was last seen, or Never seen", async () => {
    render([
      worker("stale-biff", { sessions: [], active: false }),
      worker("never-happy", { sessions: [], lastSeenAt: null, active: false }),
    ]);

    expect(await screen.findByText("Last seen 1m ago")).toBeTruthy();
    expect(screen.getByText("Never seen")).toBeTruthy();
  });

  test("expanding shows one block per session with its facts", async () => {
    await expand(
      worker("fresh-loft", {
        sessions: [
          session({
            instance: "loman-host:4242",
            buildVersion: "0.3.1",
            protocolVersion: 2,
            createdAt: ago(2 * 3_600_000),
            lastHeartbeatAt: ago(30_000),
            running: 3,
          }),
          session({ instance: "biff-host:7", running: 0 }),
        ],
      }),
    );

    expect(screen.getAllByRole("listitem", { name: /host:/ })).toHaveLength(2);
    const block = within(screen.getByRole("listitem", { name: "loman-host:4242" }));
    expect(block.getByText("build 0.3.1")).toBeTruthy();
    expect(block.getByText("protocol v2")).toBeTruthy();
    expect(block.getByText("started 2h ago")).toBeTruthy();
    expect(block.getByText("heartbeat 0m ago")).toBeTruthy();
    expect(block.getByText("3 running")).toBeTruthy();
  });

  test("the lanes line reads deterministic 10 · local LLM 1 · remote LLM off · metered API 4", async () => {
    await expand(worker("fresh-loft", { sessions: [session({ lanes })] }));

    expect(
      screen.getByText("deterministic 10 · local LLM 1 · remote LLM off · metered API 4"),
    ).toBeTruthy();
  });

  test("an unknown lane name is shown as sent", async () => {
    await expand(
      worker("fresh-loft", {
        sessions: [session({ lanes: [{ lane: "gpu_farm", limit: 2, capabilities: [] }] })],
      }),
    );

    expect(screen.getByText("gpu_farm 2")).toBeTruthy();
  });

  test("each lane's capabilities are listed under it, and an empty lane says so", async () => {
    await expand(worker("fresh-loft", { sessions: [session({ lanes })] }));

    const det = within(screen.getByRole("listitem", { name: "deterministic" }));
    expect(det.getAllByRole("listitem").map((e) => e.textContent)).toEqual(["browser", "net"]);
    const remote = within(screen.getByRole("listitem", { name: "remote LLM" }));
    expect(remote.getByText("No capabilities")).toBeTruthy();
    expect(remote.queryAllByRole("listitem")).toEqual([]);
  });

  test("a session with no lanes shows no lanes line", async () => {
    await expand(worker("fresh-loft", { sessions: [session({ lanes: [] })] }));

    expect(screen.getByRole("listitem", { name: "loman-host:4242" }).textContent).not.toContain(
      "·",
    );
    expect(screen.queryByText("No lanes")).toBeNull();
  });

  test("headings nest: token, session, base prompts", async () => {
    const qualify = { task: "qualify", version: "qualify-v2", template: "Judge" };
    await expand(worker("fresh-loft", { sessions: [session({ prompts: [qualify] })] }));
    expect(screen.getByRole("heading", { level: 4, name: /^fresh-loft/ })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 5, name: "loman-host:4242" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 6, name: "Base prompts (1)" })).toBeTruthy();
  });

  test("a session's base prompts are shown read-only with their version", async () => {
    const qualify = { task: "qualify", version: "qualify-v2", template: "Judge {{guidance}}" };
    await expand(worker("fresh-loft", { sessions: [session({ prompts: [qualify] })] }));

    expect(screen.getByText("Base prompts (1)")).toBeTruthy();
    expect(screen.getByText("qualify · qualify-v2")).toBeTruthy();
    expect(screen.getByText("Judge {{guidance}}").tagName).toBe("PRE");
    expect(screen.queryAllByRole("textbox")).toEqual([]);
  });
});

describe("revoke", () => {
  test("only non-revoked workers have a Revoke button", async () => {
    render([
      worker("fresh-loft"),
      worker("stale-biff", { lastSeenAt: ago(11 * 60_000), active: false }),
      worker("revoked-loman", { revokedAt: "2026-02-01T00:00:00.000Z", active: false }),
    ]);

    await screen.findByText("fresh-loft");
    expect(screen.getByRole("button", { name: "Revoke fresh-loft" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revoke stale-biff" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Revoke revoked-loman" })).toBeNull();
  });

  test("revoking asks for confirmation, then moves the worker to Inactive", async () => {
    const w = worker("fresh-loft");
    let revoked = false;
    const list = mock(async () =>
      reply(200, [revoked ? { ...w, revokedAt: "2026-02-01T00:00:00.000Z", active: false } : w]),
    );
    const revoke = mock(async () => {
      revoked = true;
      return reply(204);
    });
    inRouter(<Workers />, {
      workers: { $get: list, ":id": { revoke: { $post: revoke } } },
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke fresh-loft" }));
    expect(revoke).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm revoke fresh-loft" }));

    await waitFor(() => expect(within(section("Inactive")).getByText("fresh-loft")).toBeTruthy());
    expect(revoke).toHaveBeenCalledWith({ param: { id: w.id } });
    expect(screen.queryByRole("button", { name: "Revoke fresh-loft" })).toBeNull();
  });

  test("focus returns to the card's Revoke button after Keep", async () => {
    render([worker("fresh-loft")]);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke fresh-loft" }));
    await user.click(screen.getByRole("button", { name: "Keep fresh-loft" }));

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Revoke fresh-loft" }));
  });

  test("Keep cancels the revoke", async () => {
    const revoke = mock(async () => reply(204));
    render([worker("fresh-loft")], { ":id": { revoke: { $post: revoke } } });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke fresh-loft" }));
    await user.click(screen.getByRole("button", { name: "Keep fresh-loft" }));

    expect(screen.getByRole("button", { name: "Revoke fresh-loft" })).toBeTruthy();
    expect(revoke).not.toHaveBeenCalled();
  });

  test("a failed revoke shows an error line", async () => {
    const revoke = mock(async () => reply(500));
    render([worker("fresh-loft")], { ":id": { revoke: { $post: revoke } } });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke fresh-loft" }));
    await user.click(screen.getByRole("button", { name: "Confirm revoke fresh-loft" }));

    expect(await screen.findByText("Could not revoke the worker.")).toBeTruthy();
  });
});

describe("no workers", () => {
  test("no workers shows how to start one", async () => {
    render([]);

    expect(await screen.findByText("No one's on the road.")).toBeTruthy();
    expect(screen.getByText("bun run worker")).toBeTruthy();
  });

  test("System's empty workers state links to the worker tokens section", async () => {
    const router = render([]);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("link", { name: "Create a worker token" }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
    expect(router.state.location.search).toEqual({ section: "workers" });
  });
});
