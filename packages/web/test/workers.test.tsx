import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkersScreen } from "../src/routes/workers";
import { renderWithClient, reply } from "./helpers";

const ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const worker = (revokedAt: string | null) => ({
  id: ID,
  name: "laptop",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: null,
  revokedAt,
  capabilities: ["browser"],
  prompts: [] as { task: string; version: string; template: string }[],
});

describe("workers screen", () => {
  test("new token is shown once", async () => {
    const list = mock(async () => reply(200, [worker(null)]));
    const create = mock(async () =>
      reply(201, { id: ID, name: "laptop", token: "secret-token-123", createdAt: "x" }),
    );
    renderWithClient(<WorkersScreen />, {
      workers: { $get: list, $post: create },
    });
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Worker name"), "laptop");
    await user.click(screen.getByRole("button", { name: "Create worker" }));

    expect(await screen.findByDisplayValue("secret-token-123")).toBeTruthy();
    expect(screen.getByText("Copy this token now. It won't be shown again.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByDisplayValue("secret-token-123")).toBeNull();
    expect(document.body.textContent).not.toContain("secret-token-123");
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1));
    expect(document.body.textContent).not.toContain("secret-token-123");
  });

  test("revoke marks the worker revoked", async () => {
    let revoked = false;
    const list = mock(async () =>
      reply(200, [worker(revoked ? "2026-02-01T00:00:00.000Z" : null)]),
    );
    const revoke = mock(async () => {
      revoked = true;
      return reply(204);
    });
    renderWithClient(<WorkersScreen />, {
      workers: { $get: list, $post: mock(), ":id": { revoke: { $post: revoke } } },
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke laptop" }));
    expect(revoke).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm revoke" }));

    await waitFor(() => expect(screen.getByText("revoked")).toBeTruthy());
    expect(revoke).toHaveBeenCalledWith({ param: { id: ID } });
    expect(screen.queryByRole("button", { name: "Revoke laptop" })).toBeNull();
  });
});

describe("workers polling", () => {
  test("the list refreshes on its own", async () => {
    const list = mock(async () => reply(200, []));
    renderWithClient(<WorkersScreen />, { workers: { $get: list, $post: mock() } });

    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1), { timeout: 4000 });
  });
});

describe("revoke confirmation", () => {
  test("Keep cancels the revoke", async () => {
    const revoke = mock(async () => reply(204));
    renderWithClient(<WorkersScreen />, {
      workers: {
        $get: mock(async () => reply(200, [worker(null)])),
        $post: mock(),
        ":id": { revoke: { $post: revoke } },
      },
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke laptop" }));
    await user.click(screen.getByRole("button", { name: "Keep" }));

    expect(screen.getByRole("button", { name: "Revoke laptop" })).toBeTruthy();
    expect(revoke).not.toHaveBeenCalled();
  });
});

describe("workers screen failures", () => {
  test("a failed revoke shows an error line", async () => {
    const revoke = mock(async () => reply(500));
    renderWithClient(<WorkersScreen />, {
      workers: {
        $get: mock(async () => reply(200, [worker(null)])),
        $post: mock(),
        ":id": { revoke: { $post: revoke } },
      },
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke laptop" }));
    await user.click(screen.getByRole("button", { name: "Confirm revoke" }));

    expect(await screen.findByText("Could not revoke the worker.")).toBeTruthy();
  });

  test("an empty worker name is rejected before posting", async () => {
    const create = mock(async () => reply(201, {}));
    renderWithClient(<WorkersScreen />, {
      workers: { $get: mock(async () => reply(200, [])), $post: create },
    });
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Worker name"), "   ");
    await user.click(screen.getByRole("button", { name: "Create worker" }));

    expect(await screen.findByText(/^name:/)).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
  });

  test("each worker's base prompts show read-only with task and version", async () => {
    const withPrompt = {
      ...worker(null),
      prompts: [{ task: "qualify", version: "qualify-v2", template: "Judge {{guidance}}" }],
    };
    renderWithClient(<WorkersScreen />, {
      workers: { $get: mock(async () => reply(200, [withPrompt])), $post: mock() },
    });

    expect(await screen.findByText("Base prompts (1)")).toBeTruthy();
    expect(screen.getByText("qualify · qualify-v2")).toBeTruthy();
    const pre = screen.getByText("Judge {{guidance}}");
    expect(pre.tagName).toBe("PRE");
    const details = pre.closest("details") as HTMLElement;
    expect(details.hasAttribute("open")).toBe(false);
    expect(within(details).queryAllByRole("textbox")).toEqual([]);
  });

  test("a worker with no prompts says so", async () => {
    renderWithClient(<WorkersScreen />, {
      workers: { $get: mock(async () => reply(200, [worker(null)])), $post: mock() },
    });

    expect(await screen.findByText("No base prompts reported")).toBeTruthy();
  });
});
