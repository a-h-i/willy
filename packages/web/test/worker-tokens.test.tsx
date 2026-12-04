import { describe, expect, mock, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { getDefaultNormalizer, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkerTokensSection } from "../src/settings/worker-tokens";
import { renderWithClient, reply } from "./helpers";

const TOKEN = "willy_wk_3f9a1c7e5b2d4a60";
const liveSession = (n: number) => ({
  id: `0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c${String(n).padStart(2, "0")}`,
});
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
let seq = 0;
const worker = (name: string, over: Record<string, unknown> = {}) => ({
  id: `6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8b${String(++seq).padStart(2, "0")}`,
  name,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: ago(5 * 60_000) as string | null,
  revokedAt: null as string | null,
  active: true,
  sessions: [],
  ...over,
});

function fakeWorkers(initial: ReturnType<typeof worker>[]) {
  const state = { list: initial };
  const create = mock(async (arg: { json: { name: string } }) =>
    reply(201, {
      id: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c01",
      name: arg.json.name,
      token: TOKEN,
      createdAt: "2026-12-02T10:00:00.000Z",
    }),
  );
  const revoke = mock(async (arg: { param: { id: string } }) => {
    state.list = state.list.map((w) =>
      w.id === arg.param.id ? { ...w, revokedAt: "2026-12-02T10:05:00.000Z", active: false } : w,
    );
    return reply(204);
  });
  const list = mock(async () => reply(200, state.list));
  return {
    create,
    revoke,
    list,
    client: { workers: { $get: list, $post: create, ":id": { revoke: { $post: revoke } } } },
  };
}

async function createToken(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name: "Create token" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Create token" }));
  await user.type(dialog.getByLabelText("Name"), name);
  await user.click(dialog.getByRole("button", { name: "Create" }));
  return dialog;
}

describe("worker tokens", () => {
  test("creating a token shows it once with one shell line to start a worker", async () => {
    const fake = fakeWorkers([]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();

    await createToken(user, "loft-worker");

    const shown = within(await screen.findByRole("dialog", { name: "Worker token created" }));
    expect(fake.create).toHaveBeenCalledWith({ json: { name: "loft-worker" } });
    expect(
      shown.getByText(
        /^WILLY_API_URL=http\S+[^/] WILLY_WORKER_TOKEN=willy_wk_3f9a1c7e5b2d4a60 bun run worker$/,
        { normalizer: getDefaultNormalizer({ trim: false, collapseWhitespace: false }) },
      ),
    ).toBeTruthy();
    expect(shown.getByText("willy will not show this token again.")).toBeTruthy();
    expect(shown.getByRole("button", { name: "Done" })).toBeTruthy();
  });

  test("closing the dialog removes the token from the page", async () => {
    const fake = fakeWorkers([]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();
    const created = await createToken(user, "loft-worker");
    await created.findByText(/WILLY_WORKER_TOKEN/);

    await user.click(await screen.findByRole("button", { name: "Done" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(document.body.textContent).not.toContain(TOKEN);
    await user.click(screen.getByRole("button", { name: "Create token" }));
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  test("Escape and an outside click do not close the dialog while the token shows", async () => {
    renderWithClient(<WorkerTokensSection />, fakeWorkers([]).client);
    const user = userEvent.setup();
    await createToken(user, "loft-worker");
    await screen.findByText(/WILLY_WORKER_TOKEN/);

    await user.keyboard("{Escape}");
    const overlay = screen.getByRole("dialog").previousElementSibling;
    if (!overlay) throw new Error("no overlay");
    await user.click(overlay);

    expect(screen.getByText(/WILLY_WORKER_TOKEN=willy_wk/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
  });

  test("the token block takes focus when the token appears", async () => {
    renderWithClient(<WorkerTokensSection />, fakeWorkers([]).client);
    const user = userEvent.setup();
    await createToken(user, "loft-worker");

    const block = await screen.findByLabelText("Worker environment");
    await waitFor(() => expect(document.activeElement).toBe(block));
  });

  test("Copy token writes only the token to the clipboard", async () => {
    const fake = fakeWorkers([]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();
    await createToken(user, "loft-worker");

    await user.click(await screen.findByRole("button", { name: "Copy token" }));

    expect(await navigator.clipboard.readText()).toBe(TOKEN);
    expect(within(await screen.findByRole("status")).getByText("Copied.")).toBeTruthy();
  });

  test("a name in use shows the error", async () => {
    const fake = fakeWorkers([]);
    fake.create.mockImplementation(async () => reply(409, { error: "name_taken" }));
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();

    const dialog = await createToken(user, "loft-worker");

    expect(await dialog.findByText("A worker already has that name.")).toBeTruthy();
    const field = dialog.getByLabelText("Name");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(field);
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  test("a blank name is refused before any request", async () => {
    const fake = fakeWorkers([]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();

    const dialog = await createToken(user, "   ");

    expect(dialog.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true");
    expect(fake.create).not.toHaveBeenCalled();
  });

  test("a created token appears in the list without its secret", async () => {
    const fake = fakeWorkers([]);
    fake.create.mockImplementation(async (arg) => {
      fake.client.workers.$get = mock(async () => reply(200, [worker(arg.json.name)]));
      return reply(201, {
        id: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c01",
        name: arg.json.name,
        token: TOKEN,
        createdAt: "2026-12-02T10:00:00.000Z",
      });
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithClient(<WorkerTokensSection />, fake.client, queryClient);
    const user = userEvent.setup();
    await createToken(user, "loft-worker");
    await user.click(await screen.findByRole("button", { name: "Done" }));

    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(TOKEN);
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    const list = await screen.findByRole("list", { name: "Worker tokens" });
    expect(await within(list).findByText("loft-worker")).toBeTruthy();
    expect(within(list).getByText(/Last used/)).toBeTruthy();
  });

  test("a row shows when the token was created and last used, or Never used", async () => {
    const fake = fakeWorkers([worker("loft-worker"), worker("fresh", { lastSeenAt: null })]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const list = await screen.findByRole("list", { name: "Worker tokens" });
    expect(await within(list).findAllByText("Created 2026-01-01")).toHaveLength(2);
    expect(within(list).getByText(/Last used 5m ago/)).toBeTruthy();
    expect(within(list).getByText("Never used")).toBeTruthy();
  });

  test("the list marks revoked tokens and has no revoke button for them", async () => {
    const fake = fakeWorkers([
      worker("loft-worker"),
      worker("never-called", { lastSeenAt: null, active: false }),
      worker("old-biff", { revokedAt: "2026-02-01T00:00:00.000Z", active: false }),
    ]);
    renderWithClient(<WorkerTokensSection />, fake.client);

    const list = await screen.findByRole("list", { name: "Worker tokens" });
    const row = async (name: string) => {
      const item = (await within(list).findByText(name)).closest("li");
      if (!item) throw new Error(name);
      return within(item);
    };
    expect((await row("loft-worker")).getByText(/Last used 5m ago/)).toBeTruthy();
    expect((await row("never-called")).getByText("Never used")).toBeTruthy();
    expect((await row("old-biff")).getByText("revoked")).toBeTruthy();
    expect((await row("old-biff")).queryByRole("button", { name: "Revoke old-biff" })).toBeNull();
  });

  test("a row shows its live session count only when it has one", async () => {
    const fake = fakeWorkers([
      worker("one-session", { sessions: [liveSession(1)] }),
      worker("two-sessions", { sessions: [liveSession(2), liveSession(3)] }),
      worker("idle"),
    ]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const list = await screen.findByRole("list", { name: "Worker tokens" });
    expect(await within(list).findByText("1 live session")).toBeTruthy();
    expect(within(list).getByText("2 live sessions")).toBeTruthy();
    expect(within(list).getAllByText(/live session/)).toHaveLength(2);
  });

  test("the revoke confirm names the sessions it ends", async () => {
    const fake = fakeWorkers([
      worker("busy", { sessions: [liveSession(1), liveSession(2)] }),
      worker("solo", { sessions: [liveSession(3)] }),
      worker("idle"),
    ]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();
    const confirmFor = async (name: string) => {
      await user.click(await screen.findByRole("button", { name: `Revoke ${name}` }));
      const dialog = await screen.findByRole("dialog", { name: `Revoke ${name}?` });
      const text = dialog.textContent ?? "";
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
      return text;
    };
    expect(await confirmFor("busy")).toContain("Revoking ends its 2 live sessions.");
    expect(await confirmFor("solo")).toContain("Revoking ends its 1 live session.");
    expect(await confirmFor("idle")).not.toContain("Revoking ends");
  });

  test("Revoke asks first and the row shows revoked", async () => {
    const w = worker("loft-worker");
    const fake = fakeWorkers([w, worker("other-worker")]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke loft-worker" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Revoke loft-worker?" }));
    expect(fake.revoke).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Revoke" }));

    expect(fake.revoke).toHaveBeenCalledWith({ param: { id: w.id } });
    const list = screen.getByRole("list", { name: "Worker tokens" });
    await waitFor(() => expect(within(list).getByText("revoked")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Revoke loft-worker" })).toBeNull();
    expect(await screen.findByText("loft-worker is revoked.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(list));
  });

  test("cancelling the revoke leaves the worker and returns focus to its button", async () => {
    const fake = fakeWorkers([worker("loft-worker")]);
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke loft-worker" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(fake.revoke).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Revoke loft-worker" }),
      ),
    );
  });

  test("a failed revoke says so", async () => {
    const fake = fakeWorkers([worker("loft-worker")]);
    fake.revoke.mockImplementation(async () => reply(500));
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke loft-worker" }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Revoke" }));

    expect(await screen.findByText("Could not revoke loft-worker.")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Revoke loft-worker" }),
      ),
    );
  });

  test("a late failed revoke on one row does not steal focus from a later cancel on another", async () => {
    const fake = fakeWorkers([worker("a-worker"), worker("b-worker")]);
    fake.revoke.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return reply(500);
    });
    renderWithClient(<WorkerTokensSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke a-worker" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke" }),
    );
    await user.click(await screen.findByRole("button", { name: "Revoke b-worker" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await screen.findByText("Could not revoke a-worker.");
    await user.click(await screen.findByRole("button", { name: "Revoke b-worker" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Revoke b-worker" })),
    );
  });

  test("Escape closes an ordinary dialog", async () => {
    renderWithClient(<WorkerTokensSection />, fakeWorkers([worker("loft-worker")]).client);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Revoke loft-worker" }));
    await screen.findByRole("dialog", { name: "Revoke loft-worker?" });

    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
  });

  test("the empty state offers to create a token", async () => {
    renderWithClient(<WorkerTokensSection />, fakeWorkers([]).client);

    expect(await screen.findByText("No one's on the road.")).toBeTruthy();
    expect(screen.getByText("Create a token to start a worker.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create token" })).toBeTruthy();
  });
});
