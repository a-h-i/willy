import { describe, expect, mock, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { getDefaultNormalizer, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { McpTokensSection } from "../src/settings/mcp-tokens";
import { renderWithClient, reply } from "./helpers";

const TOKEN = "willy_mcp_Q2xhdWRlQ29kZVNlY3JldFRva2VuRm9yVGVzdHNPbmx5MDA";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
let seq = 0;
const mcpToken = (name: string, over: Record<string, unknown> = {}) => ({
  id: `7a1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8b${String(++seq).padStart(2, "0")}`,
  name,
  createdAt: "2026-11-01T00:00:00.000Z",
  lastUsedAt: ago(5 * 60_000) as string | null,
  ...over,
});

function fakeTokens(initial: ReturnType<typeof mcpToken>[]) {
  const state = { list: initial };
  const create = mock(async (arg: { json: { name: string } }) => {
    const row = mcpToken(arg.json.name, {
      createdAt: "2026-12-03T10:00:00.000Z",
      lastUsedAt: null,
    });
    state.list = [row, ...state.list];
    return reply(201, { ...row, token: TOKEN });
  });
  const revoke = mock(async (arg: { param: { id: string } }) => {
    state.list = state.list.filter((t) => t.id !== arg.param.id);
    return reply(204);
  });
  const list = mock(async () => reply(200, state.list));
  return {
    create,
    revoke,
    list,
    client: {
      account: { "mcp-tokens": { $get: list, $post: create, ":id": { $delete: revoke } } },
    },
  };
}

const exact = { normalizer: getDefaultNormalizer({ trim: false, collapseWhitespace: false }) };

async function createToken(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name: "Create token" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Create MCP token" }));
  await user.type(dialog.getByLabelText("Name"), name);
  await user.click(dialog.getByRole("button", { name: "Create" }));
  return dialog;
}

async function confirmRevoke(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name: `Revoke ${name}` }));
  const dialog = within(await screen.findByRole("dialog", { name: `Revoke ${name}?` }));
  await user.click(dialog.getByRole("button", { name: "Revoke" }));
}

const listOf = () => screen.findByRole("list", { name: "MCP tokens" });

describe("MCP tokens", () => {
  test("creating a token shows it once with the claude mcp add line", async () => {
    const fake = fakeTokens([]);
    renderWithClient(<McpTokensSection />, fake.client);
    const user = userEvent.setup();

    await createToken(user, "Claude Code");

    const shown = within(await screen.findByRole("dialog", { name: "MCP token created" }));
    expect(fake.create).toHaveBeenCalledWith({ json: { name: "Claude Code" } });
    expect(shown.getByText(TOKEN, exact)).toBeTruthy();
    expect(
      shown.getByText(
        new RegExp(
          `^claude mcp add --scope user --transport http willy http\\S+[^/]/mcp --header "Authorization: Bearer ${TOKEN}"$`,
        ),
        exact,
      ),
    ).toBeTruthy();
    expect(
      shown.getByText(
        `Keep it at user scope. In a project's .mcp.json use \${WILLY_MCP_TOKEN} instead of the token itself.`,
      ),
    ).toBeTruthy();
    expect(shown.getByText("willy will not show this token again.")).toBeTruthy();
  });

  test("the token block takes focus and Escape does not close the dialog while the token shows", async () => {
    renderWithClient(<McpTokensSection />, fakeTokens([]).client);
    const user = userEvent.setup();
    await createToken(user, "Claude Code");

    const block = await screen.findByLabelText("Token and command");
    await waitFor(() => expect(document.activeElement).toBe(block));
    await user.keyboard("{Escape}");
    expect(screen.getByText(TOKEN, exact)).toBeTruthy();
  });

  test("Copy token and Copy command write them to the clipboard and say so", async () => {
    renderWithClient(<McpTokensSection />, fakeTokens([]).client);
    const user = userEvent.setup();
    await createToken(user, "Claude Code");
    const shown = within(await screen.findByRole("dialog", { name: "MCP token created" }));

    await user.click(shown.getByRole("button", { name: "Copy token" }));
    expect(await navigator.clipboard.readText()).toBe(TOKEN);
    expect(await shown.findByText("Token copied.")).toBeTruthy();

    await user.click(shown.getByRole("button", { name: "Copy command" }));
    expect(await navigator.clipboard.readText()).toMatch(/^claude mcp add .*Bearer willy_mcp_/);
    expect(await shown.findByText("Command copied.")).toBeTruthy();
  });

  test("closing the dialog leaves only the name in the list", async () => {
    const fake = fakeTokens([]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithClient(<McpTokensSection />, fake.client, queryClient);
    const user = userEvent.setup();
    await createToken(user, "Claude Code");
    await screen.findByRole("dialog", { name: "MCP token created" });

    await user.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    const list = await listOf();
    expect(await within(list).findByText("Claude Code")).toBeTruthy();
    expect(within(list).getByText("Never used")).toBeTruthy();
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(TOKEN);
  });

  test("a row shows when the token was created and last used", async () => {
    renderWithClient(
      <McpTokensSection />,
      fakeTokens([mcpToken("Claude Code"), mcpToken("Codex", { lastUsedAt: null })]).client,
    );
    const list = await listOf();
    expect(await within(list).findAllByText("Created 2026-11-01")).toHaveLength(2);
    expect(within(list).getByText("Last used 5m ago")).toBeTruthy();
    expect(within(list).getByText("Never used")).toBeTruthy();
  });

  test("no tokens says how to connect an assistant", async () => {
    renderWithClient(<McpTokensSection />, fakeTokens([]).client);
    expect(await screen.findByText("No MCP tokens yet.")).toBeTruthy();
  });

  test("revoking asks first", async () => {
    const first = mcpToken("Claude Code");
    const fake = fakeTokens([first, mcpToken("Codex")]);
    renderWithClient(<McpTokensSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke Claude Code" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Revoke Claude Code?" }));
    expect(fake.revoke).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Revoke" }));

    expect(fake.revoke).toHaveBeenCalledWith({ param: { id: first.id } });
    const list = await listOf();
    await waitFor(() =>
      expect(within(list).queryByText("Claude Code")?.textContent).toBeUndefined(),
    );
    expect(await screen.findByText("Claude Code is revoked.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(list));
  });

  test("Cancel in the revoke dialog keeps the token", async () => {
    const fake = fakeTokens([mcpToken("Claude Code")]);
    renderWithClient(<McpTokensSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Revoke Claude Code" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Revoke Claude Code?" }));
    await user.click(dialog.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.revoke).not.toHaveBeenCalled();
    expect(within(await listOf()).getByText("Claude Code")).toBeTruthy();
  });

  test("a token that is already gone refreshes the list, says so and focuses Create token", async () => {
    const fake = fakeTokens([mcpToken("Claude Code")]);
    fake.revoke.mockImplementation(async () => {
      fake.client.account["mcp-tokens"].$get = mock(async () => reply(200, []));
      return reply(404, { error: "not_found" });
    });
    renderWithClient(<McpTokensSection />, fake.client);
    const user = userEvent.setup();

    await confirmRevoke(user, "Claude Code");

    expect(await screen.findByText("Claude Code is already gone.")).toBeTruthy();
    expect(await screen.findByText("No MCP tokens yet.")).toBeTruthy();
    expect(screen.queryByText("Could not revoke Claude Code.")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Create token" })),
    );
  });

  test("revoking your only token puts focus on Create token", async () => {
    renderWithClient(<McpTokensSection />, fakeTokens([mcpToken("Claude Code")]).client);
    const user = userEvent.setup();

    await confirmRevoke(user, "Claude Code");

    expect(await screen.findByText("No MCP tokens yet.")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Create token" })),
    );
  });

  test("a revoke that fails says so, keeps the row and puts focus back on its Revoke", async () => {
    const fake = fakeTokens([mcpToken("Claude Code")]);
    fake.revoke.mockImplementation(async () => reply(500, { error: "internal" }));
    renderWithClient(<McpTokensSection />, fake.client);
    const user = userEvent.setup();

    await confirmRevoke(user, "Claude Code");

    expect(await screen.findByText("Could not revoke Claude Code.")).toBeTruthy();
    expect(within(await listOf()).getByText("Claude Code")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Revoke Claude Code" }),
      ),
    );
  });

  test("a taken name shows the error under the field", async () => {
    const fake = fakeTokens([]);
    fake.create.mockImplementation(async () => reply(409, { error: "name_taken" }));
    renderWithClient(<McpTokensSection />, fake.client);
    const user = userEvent.setup();

    const dialog = await createToken(user, "Claude Code");

    expect(await dialog.findByText("You already have a token with that name.")).toBeTruthy();
    const field = dialog.getByLabelText("Name");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(field);
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  test("a blank name is refused before any request", async () => {
    const fake = fakeTokens([]);
    renderWithClient(<McpTokensSection />, fake.client);
    const user = userEvent.setup();

    const dialog = await createToken(user, "   ");

    expect(dialog.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true");
    expect(fake.create).not.toHaveBeenCalled();
  });
});
