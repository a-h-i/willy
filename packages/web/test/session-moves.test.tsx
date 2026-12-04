import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UserStatus } from "@willy/shared";
import { notifyUnauthorized } from "../src/api";
import { AuthGate } from "../src/auth/auth-gate";
import {
  type MovableLead,
  StatusChangeProvider,
  UNDO_MS,
  useStatusChange,
} from "../src/leads/status-change";
import { authStatus, OTHER_USER, renderWithClient, reply, TEST_USER, withAuth } from "./helpers";

const BIFF = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c01";
const MARGIN = 100;
const lead: MovableLead = {
  companyId: BIFF,
  name: "Biff Ltd",
  status: "ready",
  prospect: true,
  topService: null,
  pitched: [],
};

function MoveButton({ to }: { to: UserStatus }) {
  const { requestMove } = useStatusChange();
  return (
    <button type="button" onClick={() => requestMove(lead, to)}>
      Move
    </button>
  );
}

function setup(
  to: UserStatus,
  post: () => Promise<ReturnType<typeof reply>> = async () => reply(201, {}),
) {
  const state = { status: authStatus() };
  const posts = mock(async (_args: unknown, _options?: unknown) => post());
  const auth = {
    status: { $get: mock(async () => reply(200, state.status)) },
    login: { $post: mock(async () => reply(200, state.status.user)) },
  };
  const fake = withAuth(
    {
      leads: {
        ":companyId": { transitions: { $post: posts } },
        ready: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
      },
    },
    auth,
  );
  renderWithClient(
    <AuthGate>
      <StatusChangeProvider>
        <MoveButton to={to} />
      </StatusChangeProvider>
    </AuthGate>,
    fake,
  );
  return { state, posts };
}

const scope = globalThis as { jest?: typeof jest };
let user: ReturnType<typeof userEvent.setup>;

beforeEach(() => {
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

const advance = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function endSession(state: { status: ReturnType<typeof authStatus> }) {
  state.status = authStatus({ user: null });
  act(() => notifyUnauthorized());
  await screen.findByRole("heading", { name: "Sign in" });
}

async function signBackIn(state: { status: ReturnType<typeof authStatus> }, as = TEST_USER) {
  state.status = authStatus({ user: as });
  await user.type(screen.getByLabelText("Password"), "correct horse battery");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() =>
    expect(screen.queryByRole("heading", { name: "Sign in" })?.textContent).toBeUndefined(),
  );
}

describe("a held move and the session", () => {
  test("it is not sent while Sign in is shown, and is sent once after the same user signs in", async () => {
    const { state, posts } = setup("cold");
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await screen.findByText(/Biff Ltd marked/);
    await endSession(state);

    setVisibility("hidden");
    await advance(UNDO_MS + MARGIN);
    expect(posts).not.toHaveBeenCalled();
    expect(screen.getByText(/Biff Ltd marked/)).toBeTruthy();

    setVisibility("visible");
    await signBackIn(state);
    expect(posts).not.toHaveBeenCalled();
    expect(screen.getByText(/Biff Ltd marked/)).toBeTruthy();

    await advance(UNDO_MS + MARGIN);
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1));
  });

  test("a different user signing in drops it", async () => {
    const { state, posts } = setup("cold");
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await screen.findByText(/Biff Ltd marked/);
    await endSession(state);
    await signBackIn(state, OTHER_USER);

    await advance(UNDO_MS + MARGIN);
    expect(posts).not.toHaveBeenCalled();
    expect(screen.queryByText(/Biff Ltd marked/)).toBeNull();
  });

  test("a move the API refuses with 401 stays held instead of being dropped", async () => {
    const { posts } = setup("cold", async () => reply(401, { error: "unauthorized" }));
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await screen.findByText(/Biff Ltd marked/);
    await advance(UNDO_MS + MARGIN);
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1));

    await screen.findByText(/Biff Ltd marked/);
    expect(screen.queryByText(/Could not move/)).toBeNull();
  });

  test("a reason typed in a move dialog is still there after the same user signs in", async () => {
    const { state } = setup("disqualified");
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await user.type(await screen.findByLabelText("Reason (optional)"), "Went with a rival");
    await endSession(state);
    expect(screen.queryByRole("dialog")).toBeNull();

    await signBackIn(state);
    const reason = (await screen.findByLabelText("Reason (optional)")) as HTMLTextAreaElement;
    expect(reason.value).toBe("Went with a rival");
  });

  test("closing the page while Sign in is shown sends nothing", async () => {
    const { state, posts } = setup("cold");
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await screen.findByText(/Biff Ltd marked/);
    await endSession(state);

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await advance(MARGIN);
    expect(posts).not.toHaveBeenCalled();
  });

  test("closing the page with a move held and no lock sends it", async () => {
    const { posts } = setup("cold");
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await screen.findByText(/Biff Ltd marked/);

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1));
  });

  test("a cancelled move dialog does not leave its reason for the next one", async () => {
    setup("disqualified");
    await user.click(await screen.findByRole("button", { name: "Move" }));
    await user.type(await screen.findByLabelText("Reason (optional)"), "Went with a rival");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());

    await user.click(screen.getByRole("button", { name: "Move" }));
    const reason = (await screen.findByLabelText("Reason (optional)")) as HTMLTextAreaElement;
    expect(reason.value).toBe("");
  });
});
