import { describe, expect, mock, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuthStatus } from "@willy/shared";
import { AuthGate } from "../src/auth/auth-gate";
import { AccountSection } from "../src/settings/account";
import { TeamSection } from "../src/settings/team";
import { authStatus, OTHER_USER, renderWithClient, reply, TEST_USER, withAuth } from "./helpers";

const NEW_PASSWORD = "a-long-new-password";

const member = (over: Record<string, unknown> = {}) => ({
  id: OTHER_USER.id,
  name: OTHER_USER.name,
  email: OTHER_USER.email,
  createdAt: "2026-01-02T10:00:00.000Z",
  disabledAt: null,
  you: false,
  ...over,
});
const me = member({ id: TEST_USER.id, name: TEST_USER.name, email: TEST_USER.email, you: true });

function fakeTeam(
  pages: { items: unknown[]; nextCursor: string | null }[],
  status: Partial<AuthStatus> = {},
) {
  const list = mock(async (arg: { query: { cursor?: string } }) =>
    reply(200, pages[arg.query.cursor ? Number(arg.query.cursor) : 0]),
  );
  const state = { signedIn: true };
  const logout = mock(async () => {
    state.signedIn = false;
    return reply(204);
  });
  const put = mock(async (_arg: unknown) => reply(204));
  return {
    list,
    logout,
    put,
    users: {
      $get: list,
      $post: mock(async (_arg: unknown) => reply(201, member({ name: "Happy Loman" }))),
      ":id": {
        disable: { $post: mock(async (_arg: unknown) => reply(204)) },
        enable: { $post: mock(async (_arg: unknown) => reply(204)) },
        password: { $put: mock(async (_arg: unknown) => reply(204)) },
      },
    },
    account: { "mcp-tokens": { $get: async () => reply(200, []) } },
    auth: {
      status: {
        $get: async () =>
          reply(200, authStatus(state.signedIn ? status : { ...status, user: null })),
      },
      logout: { $post: logout },
      password: { $put: put },
      login: { $post: async () => reply(200, TEST_USER) },
    },
  };
}

function renderScreen(fake: ReturnType<typeof fakeTeam>, queryClient?: QueryClient) {
  return renderWithClient(
    <AuthGate>
      <AccountSection />
      <TeamSection />
    </AuthGate>,
    withAuth(fake, fake.auth),
    queryClient,
  );
}

async function rowOf(name: string) {
  const list = await screen.findByRole("list", { name: "Team" });
  const item = (await within(list).findByText(name)).closest("li");
  if (!item) throw new Error(`no row for ${name}`);
  return within(item);
}

async function openChangePassword(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Change password" }));
  return within(await screen.findByRole("dialog", { name: "Change password" }));
}

describe("account", () => {
  test("You shows the signed-in user's name and email", async () => {
    renderScreen(fakeTeam([{ items: [me], nextCursor: null }]));
    const section = within(
      await screen
        .findByRole("heading", { name: "You" })
        .then((h) => h.closest("section") as HTMLElement),
    );
    expect(section.getByText("Linda Loman")).toBeTruthy();
    expect(section.getByText("linda@loman.example")).toBeTruthy();
  });

  test("Account offers your MCP tokens", async () => {
    renderScreen(fakeTeam([{ items: [me], nextCursor: null }]));
    expect(await screen.findByRole("heading", { name: "MCP tokens" })).toBeTruthy();
    expect(await screen.findByText("No MCP tokens yet.")).toBeTruthy();
  });

  test("changing the password with a wrong current one shows the error and keeps the dialog", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    fake.put.mockImplementation(async () => reply(403, { error: "wrong_password" }));
    renderScreen(fake);
    const user = userEvent.setup();
    const dialog = await openChangePassword(user);

    await user.type(dialog.getByLabelText("Current password"), "not-the-password");
    await user.type(dialog.getByLabelText("New password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Change password" }));

    const field = await dialog.findByLabelText("Current password");
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
    expect(dialog.getByText("That is not your current password.")).toBeTruthy();
    expect(document.activeElement).toBe(field);
    expect(screen.getByRole("dialog", { name: "Change password" })).toBeTruthy();
  });

  test("a new password under 12 characters cannot be submitted", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    const dialog = await openChangePassword(user);

    await user.type(dialog.getByLabelText("Current password"), "old-password-here");
    await user.type(dialog.getByLabelText("New password"), "short");
    const submit = dialog.getByRole("button", { name: "Change password" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await user.click(submit);
    expect(fake.put).not.toHaveBeenCalled();
    expect(dialog.getByText("At least 12 characters")).toBeTruthy();

    await user.type(dialog.getByLabelText("New password"), "-and-longer");
    expect((submit as HTMLButtonElement).disabled).toBe(false);
  });

  test("a changed password closes the dialog and says the other sessions were signed out", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    const dialog = await openChangePassword(user);

    await user.type(dialog.getByLabelText("Current password"), "old-password-here");
    await user.type(dialog.getByLabelText("New password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Change password" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.put).toHaveBeenCalledWith({
      json: { current: "old-password-here", next: NEW_PASSWORD },
    });
    expect(screen.getByText("Password changed. Your other sessions were signed out.")).toBeTruthy();
  });

  test("a throttled password change says how long to wait", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    fake.put.mockImplementation(async () =>
      reply(429, { error: "too_many_attempts", retryAfterSeconds: 7 }),
    );
    renderScreen(fake);
    const user = userEvent.setup();
    const dialog = await openChangePassword(user);

    await user.type(dialog.getByLabelText("Current password"), "old-password-here");
    await user.type(dialog.getByLabelText("New password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Change password" }));

    expect(await dialog.findByText("Too many attempts. Try again in 7 seconds.")).toBeTruthy();
  });

  test("changing the password keeps the cached team list and does not refetch it", async () => {
    const fake = fakeTeam([{ items: [me, member()], nextCursor: null }]);
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(fake, queries);
    const user = userEvent.setup();
    await rowOf("Biff Loman");
    const lists = fake.list.mock.calls.length;
    const dialog = await openChangePassword(user);

    await user.type(dialog.getByLabelText("Current password"), "old-password-here");
    await user.type(dialog.getByLabelText("New password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Change password" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.list.mock.calls.length).toBe(lists);
    expect(queries.getQueryData(["users"])).toBeDefined();
    expect(await rowOf("Biff Loman")).toBeTruthy();
  });

  test("the password dialog cannot submit without the current password", async () => {
    renderScreen(fakeTeam([{ items: [me], nextCursor: null }]));
    const user = userEvent.setup();
    const dialog = await openChangePassword(user);

    await user.type(dialog.getByLabelText("New password"), NEW_PASSWORD);

    expect(
      (dialog.getByRole("button", { name: "Change password" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("the password dialog tells managers the account and which field is which", async () => {
    renderScreen(fakeTeam([{ items: [me], nextCursor: null }]));
    const dialog = await openChangePassword(userEvent.setup());

    expect(dialog.getByDisplayValue("linda@loman.example").getAttribute("autocomplete")).toBe(
      "username",
    );
    expect(dialog.getByLabelText("Current password").getAttribute("autocomplete")).toBe(
      "current-password",
    );
    expect(dialog.getByLabelText("New password").getAttribute("autocomplete")).toBe("new-password");
  });

  test("Sign out shows the sign-in screen", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Sign out" }));

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(fake.logout).toHaveBeenCalledTimes(1);
  });
});

describe("team", () => {
  test("the team lists users, marks you and offers no Disable on your row", async () => {
    renderScreen(fakeTeam([{ items: [me, member()], nextCursor: null }]));

    const mine = await rowOf("Linda Loman");
    expect(mine.getByText("you")).toBeTruthy();
    expect(mine.queryByRole("button", { name: /Disable|Set password/ })).toBeNull();
    const theirs = await rowOf("Biff Loman");
    expect(theirs.getByText("biff@loman.example")).toBeTruthy();
    expect(theirs.getByRole("button", { name: "Disable Biff Loman" })).toBeTruthy();
    expect(theirs.getByRole("button", { name: "Set password Biff Loman" })).toBeTruthy();
  });

  test("adding a user posts and shows them", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add user" }));
    expect(dialog.getByText("Pass the password on yourself; willy sends no email.")).toBeTruthy();
    fake.list.mockImplementation(async () =>
      reply(200, { items: [me, member({ name: "Happy Loman" })], nextCursor: null }),
    );

    await user.type(dialog.getByLabelText("Name"), "Happy Loman");
    await user.type(dialog.getByLabelText("Email"), "Happy@Loman.example");
    await user.type(dialog.getByLabelText("Initial password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Add user" }));

    await waitFor(() => expect(fake.users.$post).toHaveBeenCalledTimes(1));
    expect(fake.users.$post).toHaveBeenCalledWith({
      json: { name: "Happy Loman", email: "happy@loman.example", password: NEW_PASSWORD },
    });
    expect(await rowOf("Happy Loman")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
  });

  test("an empty name and a bad email get plain sentences", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add user" }));

    await user.type(dialog.getByLabelText("Email"), "not-an-address");
    await user.type(dialog.getByLabelText("Initial password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Add user" }));

    expect(await dialog.findByText("Enter a name.")).toBeTruthy();
    expect(dialog.getByText("Enter a valid email address.")).toBeTruthy();
    expect(fake.users.$post).not.toHaveBeenCalled();
  });

  test("an email in use shows the error", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    fake.users.$post.mockImplementation(async () => reply(409, { error: "email_taken" }));
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add user" }));

    await user.type(dialog.getByLabelText("Name"), "Happy Loman");
    await user.type(dialog.getByLabelText("Email"), "biff@loman.example");
    await user.type(dialog.getByLabelText("Initial password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Add user" }));

    const email = await dialog.findByLabelText("Email");
    await waitFor(() => expect(email.getAttribute("aria-invalid")).toBe("true"));
    expect(dialog.getByText("That email already has an account.")).toBeTruthy();
    expect(document.activeElement).toBe(email);
  });

  test("Disable asks first, then the row shows the disabled chip and offers Enable", async () => {
    const fake = fakeTeam([{ items: [me, member()], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(
      (await rowOf("Biff Loman")).getByRole("button", { name: "Disable Biff Loman" }),
    );
    expect(fake.users[":id"].disable.$post).not.toHaveBeenCalled();
    fake.list.mockImplementation(async () =>
      reply(200, {
        items: [me, member({ disabledAt: "2026-02-01T00:00:00.000Z" })],
        nextCursor: null,
      }),
    );

    const dialog = within(await screen.findByRole("dialog", { name: "Disable Biff Loman?" }));
    await user.click(dialog.getByRole("button", { name: "Disable" }));

    await waitFor(() =>
      expect(fake.users[":id"].disable.$post).toHaveBeenCalledWith({
        param: { id: OTHER_USER.id },
      }),
    );
    const row = await rowOf("Biff Loman");
    const enable = await row.findByRole("button", { name: "Enable Biff Loman" });
    expect(row.getByText("disabled")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(enable));
  });

  test("Cancel in the Disable dialog leaves the user enabled", async () => {
    const fake = fakeTeam([{ items: [me, member()], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(
      (await rowOf("Biff Loman")).getByRole("button", { name: "Disable Biff Loman" }),
    );

    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.users[":id"].disable.$post).not.toHaveBeenCalled();
  });

  test("Set password posts the new password for that user", async () => {
    const fake = fakeTeam([{ items: [me, member()], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(
      (await rowOf("Biff Loman")).getByRole("button", { name: "Set password Biff Loman" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Set password for Biff Loman" }),
    );

    await user.type(dialog.getByLabelText("New password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Set password" }));

    await waitFor(() => expect(fake.users[":id"].password.$put).toHaveBeenCalledTimes(1));
    expect(fake.users[":id"].password.$put).toHaveBeenCalledWith({
      param: { id: OTHER_USER.id },
      json: { password: NEW_PASSWORD },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Set password Biff Loman" }),
      ),
    );
  });

  test("Enable asks first, then posts enable and drops the chip", async () => {
    const off = member({ disabledAt: "2026-02-01T00:00:00.000Z" });
    const fake = fakeTeam([{ items: [me, off], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(
      (await rowOf("Biff Loman")).getByRole("button", { name: "Enable Biff Loman" }),
    );
    fake.list.mockImplementation(async () =>
      reply(200, { items: [me, member()], nextCursor: null }),
    );

    const dialog = within(await screen.findByRole("dialog", { name: "Enable Biff Loman?" }));
    const confirm = dialog.getByRole("button", { name: "Enable" });
    await user.click(confirm);

    await waitFor(() =>
      expect(fake.users[":id"].enable.$post).toHaveBeenCalledWith({ param: { id: OTHER_USER.id } }),
    );
    expect(fake.users[":id"].disable.$post).not.toHaveBeenCalled();
    await waitFor(async () =>
      expect((await rowOf("Biff Loman")).queryByText("disabled")?.textContent).toBeUndefined(),
    );
  });

  test("a user who is gone refreshes the list when Disable gets a 404", async () => {
    const fake = fakeTeam([{ items: [me, member()], nextCursor: null }]);
    fake.users[":id"].disable.$post.mockImplementation(async () =>
      reply(404, { error: "not_found" }),
    );
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(
      (await rowOf("Biff Loman")).getByRole("button", { name: "Disable Biff Loman" }),
    );
    const lists = fake.list.mock.calls.length;
    fake.list.mockImplementation(async () => reply(200, { items: [me], nextCursor: null }));

    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Disable" }),
    );

    expect(await screen.findByText("Could not update Biff Loman.")).toBeTruthy();
    await waitFor(() => expect(fake.list.mock.calls.length).toBeGreaterThan(lists));
    await waitFor(() =>
      expect(screen.queryByText("biff@loman.example")?.textContent).toBeUndefined(),
    );
  });

  test("an add that is throttled says how long to wait", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    fake.users.$post.mockImplementation(async () =>
      reply(429, { error: "too_many_attempts", retryAfterSeconds: 3 }),
    );
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add user" }));

    await user.type(dialog.getByLabelText("Name"), "Happy Loman");
    await user.type(dialog.getByLabelText("Email"), "happy@loman.example");
    await user.type(dialog.getByLabelText("Initial password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Add user" }));

    expect(await dialog.findByText("Too many attempts. Try again in 3 seconds.")).toBeTruthy();
  });

  test("a short initial password cannot be submitted", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }]);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add user" }));

    await user.type(dialog.getByLabelText("Name"), "Happy Loman");
    await user.type(dialog.getByLabelText("Email"), "happy@loman.example");
    await user.type(dialog.getByLabelText("Initial password"), "short");
    const submit = dialog.getByRole("button", { name: "Add user" }) as HTMLButtonElement;
    await user.click(submit);

    expect(submit.disabled).toBe(true);
    expect(fake.users.$post).not.toHaveBeenCalled();
  });

  test("adding a user while more pages exist says to load more", async () => {
    const fake = fakeTeam([
      { items: [me], nextCursor: "1" },
      { items: [], nextCursor: null },
    ]);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add user" }));

    await user.type(dialog.getByLabelText("Name"), "Happy Loman");
    await user.type(dialog.getByLabelText("Email"), "happy@loman.example");
    await user.type(dialog.getByLabelText("Initial password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Add user" }));

    expect(await screen.findByText("User added. Load more to see them at the end.")).toBeTruthy();
  });

  test("Set password for a user who is gone says so and keeps the dialog", async () => {
    const fake = fakeTeam([{ items: [me, member()], nextCursor: null }]);
    fake.users[":id"].password.$put.mockImplementation(async () =>
      reply(404, { error: "not_found" }),
    );
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(
      (await rowOf("Biff Loman")).getByRole("button", { name: "Set password Biff Loman" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Set password for Biff Loman" }),
    );

    await user.type(dialog.getByLabelText("New password"), NEW_PASSWORD);
    await user.click(dialog.getByRole("button", { name: "Set password" }));

    expect(await dialog.findByText("That user no longer exists.")).toBeTruthy();
  });

  test("the reset dialog names the target's account for password managers", async () => {
    renderScreen(fakeTeam([{ items: [me, member()], nextCursor: null }]));
    const user = userEvent.setup();
    await user.click(
      (await rowOf("Biff Loman")).getByRole("button", { name: "Set password Biff Loman" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Set password for Biff Loman" }),
    );

    expect(dialog.getByDisplayValue("biff@loman.example").getAttribute("autocomplete")).toBe(
      "username",
    );
    expect(dialog.getByLabelText("New password").getAttribute("autocomplete")).toBe("new-password");
  });

  test("Load more fetches the next page", async () => {
    const fake = fakeTeam([
      { items: [me], nextCursor: "1" },
      { items: [member()], nextCursor: null },
    ]);
    renderScreen(fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Load more" }));

    expect(await rowOf("Biff Loman")).toBeTruthy();
    expect(fake.list).toHaveBeenLastCalledWith({ query: { cursor: "1" } });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Load more" })?.textContent).toBeUndefined(),
    );
    expect(document.activeElement).toBe(screen.getByRole("list", { name: "Team" }));
  });
});

describe("with password sign-in off", () => {
  const OIDC_ONLY = { oidc: { name: "Acme ID" }, passwordLogin: false };

  test("Add user asks for no password and posts the name and email", async () => {
    const fake = fakeTeam([{ items: [me], nextCursor: null }], OIDC_ONLY);
    renderScreen(fake);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add user" }));
    expect(dialog.queryByLabelText("Initial password")).toBeNull();
    expect(
      dialog.getByText(
        "They sign in with Acme ID. willy links their first sign-in to this email when Acme ID confirms the address, or the install trusts Acme ID's addresses.",
      ),
    ).toBeTruthy();

    await user.type(dialog.getByLabelText("Email"), "happy@loman.example");
    await user.click(dialog.getByRole("button", { name: "Add user" }));
    const name = await dialog.findByLabelText("Name");
    await waitFor(() => expect(name.getAttribute("aria-invalid")).toBe("true"));
    expect(fake.users.$post).not.toHaveBeenCalled();

    await user.type(name, "Happy Loman");
    await user.click(dialog.getByRole("button", { name: "Add user" }));
    await waitFor(() => expect(fake.users.$post).toHaveBeenCalledTimes(1));
    expect(fake.users.$post).toHaveBeenCalledWith({
      json: { name: "Happy Loman", email: "happy@loman.example" },
    });
  });

  test("no one is offered a password to set or change", async () => {
    const fake = fakeTeam([{ items: [me, member()], nextCursor: null }], OIDC_ONLY);
    renderScreen(fake);
    const theirs = await rowOf("Biff Loman");
    expect(theirs.getByRole("button", { name: "Disable Biff Loman" })).toBeTruthy();
    expect(theirs.queryByRole("button", { name: "Set password Biff Loman" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change password" })).toBeNull();
  });
});
