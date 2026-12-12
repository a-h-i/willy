import { describe, expect, mock, test } from "bun:test";
import { QueryClient, useQuery } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuthStatus } from "@willy/shared";
import { useState } from "react";
import { createClient, notifyUnauthorized, onUnauthorized } from "../src/api";
import { AuthGate } from "../src/auth/auth-gate";
import { useSignOut } from "../src/auth/use-auth";
import { routeTree } from "../src/router";
import { Dialog } from "../src/ui/dialog";
import { authStatus, OTHER_USER, renderWithClient, reply, TEST_USER, withAuth } from "./helpers";

/** A fake `auth` branch whose status can be changed between calls. */
function fakeAuth(initial: AuthStatus) {
  const state = { status: initial };
  const login = mock(async (_arg: { json: { email: string; password: string } }) =>
    reply(200, TEST_USER),
  );
  const setup = mock(async (_arg: { json: Record<string, string> }) => reply(201, TEST_USER));
  const logout = mock(async () => reply(204));
  const status = mock(async () => reply(200, state.status));
  const auth = {
    status: { $get: status },
    login: { $post: login },
    setup: { $post: setup },
    logout: { $post: logout },
  };
  return { state, login, setup, logout, status, auth };
}

function pendingClient(): object {
  const handler: ProxyHandler<() => void> = {
    get: (_target, key) => (key === "then" ? undefined : new Proxy(() => {}, handler)),
    apply: () => new Promise(() => {}),
  };
  return new Proxy(() => {}, handler);
}

function Page({ load }: { load: () => Promise<number> }) {
  useQuery({ queryKey: ["held"], queryFn: load });
  return (
    <div>
      <h1>Pipeline</h1>
      <textarea aria-label="Note" />
    </div>
  );
}

function renderGate(
  fake: ReturnType<typeof fakeAuth>,
  queryClient?: QueryClient,
  load: () => Promise<number> = async () => 0,
) {
  return renderWithClient(
    <AuthGate>
      <Page load={load} />
    </AuthGate>,
    withAuth({}, fake.auth),
    queryClient,
  );
}

const emptyBar = () => window.history.replaceState({}, "", "/");

async function fillSignIn(
  user: ReturnType<typeof userEvent.setup>,
  password = "correct horse battery",
) {
  await user.type(await screen.findByLabelText("Email"), "linda@loman.example");
  await user.type(screen.getByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
}

async function fillSetUp(
  user: ReturnType<typeof userEvent.setup>,
  password = "a long enough password",
) {
  await user.type(await screen.findByLabelText("Name"), "Linda Loman");
  await user.type(screen.getByLabelText("Email"), "linda@loman.example");
  await user.type(screen.getByLabelText("Password"), password);
}

describe("set up", () => {
  test("with no users the gate shows Create the first account", async () => {
    emptyBar();
    const fake = fakeAuth(authStatus({ setupRequired: true, user: null }));
    renderGate(fake);
    expect(await screen.findByRole("heading", { name: "Create the first account" })).toBeTruthy();
    expect(screen.getByLabelText("Setup code")).toBeTruthy();
    expect(screen.getByText("It is in the API's log")).toBeTruthy();
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  test("the setup code field is hidden when the link carries ?setup= and the code is sent", async () => {
    window.history.replaceState({}, "", "/?setup=ABCDEFGH23456723ABCD");
    const fake = fakeAuth(authStatus({ setupRequired: true, user: null }));
    renderGate(fake);
    const user = userEvent.setup();
    await fillSetUp(user);
    expect(screen.queryByLabelText("Setup code")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(fake.setup).toHaveBeenCalledTimes(1));
    expect(fake.setup.mock.calls[0]?.[0]).toEqual({
      json: {
        code: "ABCDEFGH23456723ABCD",
        name: "Linda Loman",
        email: "linda@loman.example",
        password: "a long enough password",
      },
    });
  });

  test("the setup code leaves the address bar once read", async () => {
    window.history.replaceState({}, "", "/leads?setup=ABCDEFGH23456723ABCD&x=1#top");
    const fake = fakeAuth(authStatus({ setupRequired: true, user: null }));
    renderGate(fake);
    await screen.findByRole("heading", { name: "Create the first account" });
    expect(window.location.search).toBe("?x=1");
    expect(window.location.pathname).toBe("/leads");
    expect(window.location.hash).toBe("#top");
    emptyBar();
  });

  test("a code from the link that the API refuses is asked for again", async () => {
    window.history.replaceState({}, "", "/?setup=WRONGWRONGWRONGWRONG");
    const fake = fakeAuth(authStatus({ setupRequired: true, user: null }));
    fake.setup.mockImplementation(async () => reply(403, { error: "bad_setup_code" }));
    renderGate(fake);
    const user = userEvent.setup();
    await fillSetUp(user);
    await user.click(screen.getByRole("button", { name: "Create account" }));

    const field = await screen.findByLabelText("Setup code");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("That setup code isn't right.")).toBeTruthy();
    emptyBar();
  });

  test("the password rule shows as the user types and the button stays disabled under 12 characters", async () => {
    emptyBar();
    const fake = fakeAuth(authStatus({ setupRequired: true, user: null }));
    renderGate(fake);
    const user = userEvent.setup();
    const button = (await screen.findByRole("button", {
      name: "Create account",
    })) as HTMLButtonElement;
    const password = screen.getByLabelText("Password");
    expect(screen.getByText("At least 12 characters.")).toBeTruthy();
    expect(button.disabled).toBe(true);

    await user.type(password, "short");
    expect(screen.getByText("7 more characters needed.")).toBeTruthy();
    expect(button.disabled).toBe(true);

    await user.type(password, "1234567");
    expect(screen.getByText("Long enough.")).toBeTruthy();
    expect(button.disabled).toBe(false);
    expect(password.getAttribute("aria-describedby")).toContain(
      screen.getByText("Long enough.").id,
    );
  });

  test("creating the account shows the app", async () => {
    emptyBar();
    const fake = fakeAuth(authStatus({ setupRequired: true, user: null }));
    renderGate(fake);
    const user = userEvent.setup();
    await fillSetUp(user);
    await user.type(screen.getByLabelText("Setup code"), "ABCDEFGH23456723ABCD");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByRole("heading", { name: "Pipeline" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Create the first account" })).toBeNull();
  });
});

describe("sign in", () => {
  test("signed out, the gate shows Sign in and not the rail", async () => {
    const fake = fakeAuth(authStatus({ user: null }));
    const load = mock(async () => 0);
    renderGate(fake, undefined, load);
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Pipeline" })).toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Email").getAttribute("autocomplete")).toBe("username");
    expect(screen.getByLabelText("Password").getAttribute("autocomplete")).toBe("current-password");
    expect(
      screen.getByText("Forgot your password? A teammate can set a new one in Settings."),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: /^Sign in with/ })).toBeNull();
  });

  test("a wrong password shows the one error line with role alert", async () => {
    const fake = fakeAuth(authStatus({ user: null }));
    fake.login.mockImplementation(async () => reply(401, { error: "invalid_credentials" }));
    renderGate(fake);
    const user = userEvent.setup();
    await fillSignIn(user);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("That email and password don't match.");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
  });

  test("a 429 shows the seconds to wait", async () => {
    const fake = fakeAuth(authStatus({ user: null }));
    fake.login.mockImplementation(async () =>
      reply(429, { error: "too_many_attempts", retryAfterSeconds: 30 }),
    );
    renderGate(fake);
    await fillSignIn(userEvent.setup());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Too many attempts. Try again in 30 seconds.",
    );
  });

  test("signing in shows the page that was asked for", async () => {
    const fake = fakeAuth(authStatus({ user: null }));
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/system"] }),
    });
    renderWithClient(<RouterProvider router={router} />, withAuth(pendingClient(), fake.auth));
    await fillSignIn(userEvent.setup());

    expect(await screen.findByRole("heading", { level: 1, name: "System" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/system");
    expect(fake.login.mock.calls[0]?.[0]).toEqual({
      json: { email: "linda@loman.example", password: "correct horse battery" },
    });
  });

  test("the rail tile shows the user's initials", async () => {
    const fake = fakeAuth(authStatus());
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    renderWithClient(<RouterProvider router={router} />, withAuth(pendingClient(), fake.auth));
    const rail = await screen.findByRole("navigation", { name: "Main" });
    const tile = within(rail).getByRole("link", { name: "Signed in as Linda Loman" });
    expect(tile.textContent).toBe("LL");
    expect(tile.getAttribute("href")).toBe("/settings?section=account");
  });
});

describe("sign in with OIDC", () => {
  const ACME = { name: "Acme ID" };

  test("with password sign-in on, the page offers the provider's link and the form", async () => {
    emptyBar();
    renderGate(fakeAuth(authStatus({ user: null, oidc: ACME })));
    const link = await screen.findByRole("link", { name: "Sign in with Acme ID" });
    expect(link.getAttribute("href")).toEndWith("/auth/oidc/start");
    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  test("with password sign-in off, the page offers the link only", async () => {
    emptyBar();
    renderGate(fakeAuth(authStatus({ user: null, oidc: ACME, passwordLogin: false })));
    const link = await screen.findByRole("link", { name: "Sign in with Acme ID" });
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByText(/Forgot your password/)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(link));
  });

  test.each([
    [
      "not_allowed",
      "Acme ID signed you in, but this willy doesn't let that account in. Ask whoever runs willy which accounts it allows.",
    ],
    [
      "email_taken",
      "Your email already belongs to another willy account, and willy can't link your Acme ID sign-in to it. Ask whoever runs willy.",
    ],
    ["disabled", "Your willy account is disabled. A teammate can enable it in Settings."],
    [
      "no_email",
      "Acme ID didn't send a usable email address, and willy needs one. Ask whoever runs Acme ID.",
    ],
    ["failed", "Signing in with Acme ID didn't finish. Try again."],
    ["unheard_of", "Signing in with Acme ID didn't finish. Try again."],
  ])("a refusal with error=%s shows its sentence", async (code, sentence) => {
    window.history.replaceState({}, "", `/sign-in?error=${code}`);
    renderGate(fakeAuth(authStatus({ user: null, oidc: ACME })));
    expect((await screen.findByRole("alert")).textContent).toBe(sentence);
  });

  test("the error leaves the address once read, and shows without the password form", async () => {
    window.history.replaceState({}, "", "/sign-in?error=disabled");
    renderGate(fakeAuth(authStatus({ user: null, oidc: ACME, passwordLogin: false })));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Your willy account is disabled. A teammate can enable it in Settings.",
    );
    expect(window.location.pathname).toBe("/sign-in");
    expect(window.location.search).toBe("");
    emptyBar();
  });

  test("an error on any other address is not read", async () => {
    window.history.replaceState({}, "", "/?error=disabled");
    renderGate(fakeAuth(authStatus({ user: null, oidc: ACME })));
    await screen.findByRole("link", { name: "Sign in with Acme ID" });
    expect(screen.queryByRole("alert")).toBeNull();
    emptyBar();
  });

  test("a session that ends with password sign-in off brings back the link, not the form", async () => {
    emptyBar();
    const fake = fakeAuth(authStatus({ oidc: ACME, passwordLogin: false }));
    renderGate(fake);
    await screen.findByLabelText("Note");
    fake.state.status = authStatus({ user: null, oidc: ACME, passwordLogin: false });
    act(() => notifyUnauthorized());
    expect(await screen.findByRole("link", { name: "Sign in with Acme ID" })).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  test("a refusal shows once: after a password sign-in and a sign-out, Sign in has no alert", async () => {
    window.history.replaceState({}, "", "/sign-in?error=disabled");
    const fake = fakeAuth(authStatus({ user: null, oidc: ACME }));
    renderWorkspace(fake);
    await screen.findByRole("alert");
    fake.state.status = authStatus({ oidc: ACME });
    await fillSignIn(userEvent.setup());
    const leave = await screen.findByRole("button", { name: "Leave" });
    fake.state.status = authStatus({ user: null, oidc: ACME });
    await userEvent.setup().click(leave);
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    emptyBar();
  });

  test("without OIDC, an error on the sign-in address shows nothing", async () => {
    window.history.replaceState({}, "", "/sign-in?error=disabled");
    renderGate(fakeAuth(authStatus({ user: null })));
    await screen.findByRole("heading", { name: "Sign in" });
    expect(screen.queryByRole("alert")).toBeNull();
    emptyBar();
  });

  test("signed in at /sign-in, the app shows Leads at /", async () => {
    const fake = fakeAuth(authStatus());
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/sign-in"] }),
    });
    renderWithClient(<RouterProvider router={router} />, withAuth(pendingClient(), fake.auth));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(screen.queryByText("Nothing lives at this address.")).toBeNull();
  });
});

describe("a session that ends under an open page", () => {
  async function endSession(fake: ReturnType<typeof fakeAuth>) {
    fake.state.status = authStatus({ user: null });
    act(() => notifyUnauthorized());
    await screen.findByRole("heading", { name: "Sign in" });
  }

  test("a 401 from another call brings Sign in back over the page, which stays mounted and inert", async () => {
    const fake = fakeAuth(authStatus());
    renderGate(fake);
    const note = await screen.findByLabelText("Note");
    await endSession(fake);

    expect(screen.getByLabelText("Note")).toBe(note);
    const inert = note.closest("[inert]");
    expect(inert).toBeTruthy();
    expect(inert?.getAttribute("aria-hidden")).toBe("true");
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("linda@loman.example");
  });

  test("a 401 from any call but sign-in and setup is reported; one from sign-in or setup is not", async () => {
    const seen = mock(() => {});
    const stop = onUnauthorized(seen);
    const client = createClient(
      async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    );

    await client.auth.logout.$post();
    expect(seen).toHaveBeenCalledTimes(1);

    const signIn = createClient(async () => new Response("{}", { status: 401 }));
    await signIn.auth.login.$post({ json: { email: "linda@loman.example", password: "x" } });
    await signIn.auth.setup.$post({
      json: {
        code: "x",
        name: "n",
        email: "linda@loman.example",
        password: "a long enough password",
      },
    });
    expect(seen).toHaveBeenCalledTimes(1);
    stop();
  });

  test("text typed before the session ended is still there after the same user signs in", async () => {
    const fake = fakeAuth(authStatus());
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refetched = mock(async () => 1);
    renderGate(fake, queries, refetched);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Note"), "Call back on Tuesday");
    await waitFor(() => expect(refetched).toHaveBeenCalledTimes(1));
    await endSession(fake);

    fake.state.status = authStatus();
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Sign in" })?.textContent).toBeUndefined(),
    );
    expect((screen.getByLabelText("Note") as HTMLTextAreaElement).value).toBe(
      "Call back on Tuesday",
    );
    expect(screen.getByLabelText("Note").closest("[inert]")).toBeNull();
    await waitFor(() => expect(refetched).toHaveBeenCalledTimes(2));
  });

  test("a different user signing in starts from an empty cache", async () => {
    const fake = fakeAuth(authStatus());
    fake.login.mockImplementation(async () => reply(200, OTHER_USER));
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderGate(fake, queries);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Note"), "Linda's draft");
    queries.setQueryData(["leads"], [{ id: "l1" }]);
    await endSession(fake);

    fake.state.status = authStatus({ user: OTHER_USER });
    await user.clear(screen.getByLabelText("Email"));
    await user.type(screen.getByLabelText("Email"), "biff@loman.example");
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Sign in" })?.textContent).toBeUndefined(),
    );
    expect(queries.getQueryData(["leads"])).toBeUndefined();
    expect((screen.getByLabelText("Note") as HTMLTextAreaElement).value).toBe("");
  });
});

function Workspace({
  load,
  ticks,
}: {
  load: () => Promise<number>;
  ticks?: () => Promise<number>;
}) {
  const signOut = useSignOut();
  const [refused, setRefused] = useState(false);
  const [open, setOpen] = useState(false);
  useQuery({ queryKey: ["held"], queryFn: load });
  useQuery({ queryKey: ["ticks"], queryFn: ticks ?? load, refetchInterval: 20 });
  return (
    <div>
      <h1>Pipeline</h1>
      <textarea aria-label="Note" />
      <button type="button" onClick={() => signOut().catch(() => setRefused(true))}>
        Leave
      </button>
      <button type="button" onClick={() => setOpen(true)}>
        Move lead
      </button>
      {refused && <p>Could not sign out.</p>}
      <Dialog title="Reason for the move" open={open} onOpenChange={setOpen}>
        <textarea aria-label="Reason" />
      </Dialog>
    </div>
  );
}

function renderWorkspace(
  fake: ReturnType<typeof fakeAuth>,
  queries?: QueryClient,
  ticks?: () => Promise<number>,
) {
  return renderWithClient(
    <AuthGate>
      <Workspace load={async () => 0} ticks={ticks} />
    </AuthGate>,
    withAuth({}, fake.auth),
    queries,
  );
}

describe("the gate keeps hold of the cache, the page and the address", () => {
  test("a status refetch that returns another user starts from an empty cache", async () => {
    emptyBar();
    const fake = fakeAuth(authStatus());
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderGate(fake, queries);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Note"), "Linda's draft");
    queries.setQueryData(["leads"], [{ id: "l1" }]);

    fake.state.status = authStatus({ user: OTHER_USER });
    await act(() => queries.invalidateQueries({ queryKey: ["auth"] }));

    await waitFor(() =>
      expect((screen.getByLabelText("Note") as HTMLTextAreaElement).value).toBe(""),
    );
    expect(queries.getQueryData(["leads"])).toBeUndefined();
  });

  test("an open dialog does not stop Sign in being used, and comes back after the same user signs in", async () => {
    const fake = fakeAuth(authStatus());
    renderWorkspace(fake);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Move lead" }));
    await user.type(await screen.findByLabelText("Reason"), "Replied by phone");

    fake.state.status = authStatus({ user: null });
    act(() => notifyUnauthorized());
    await screen.findByRole("heading", { name: "Sign in" });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.style.pointerEvents).not.toBe("none");
    const layer = screen.getByRole("heading", { name: "Sign in" }).closest("[data-session-layer]");
    expect(layer?.closest("[aria-hidden]")).toBeNull();
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
      "correct horse battery",
    );

    fake.state.status = authStatus();
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("dialog", { name: "Reason for the move" })).toBeTruthy();
  });

  test("polling stops while Sign in is over the page", async () => {
    const fake = fakeAuth(authStatus());
    const ticks = mock(async () => 0);
    renderWorkspace(fake, undefined, ticks);
    await waitFor(() => expect(ticks.mock.calls.length).toBeGreaterThan(2));

    fake.state.status = authStatus({ user: null });
    act(() => notifyUnauthorized());
    await screen.findByRole("heading", { name: "Sign in" });
    const polls = fake.status.mock.calls.length;
    const calls = ticks.mock.calls.length;
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
    expect(ticks.mock.calls.length).toBe(calls);
    expect(fake.status.mock.calls.length).toBe(polls);
  });

  test("signing out empties the cache and shows Sign in; a refused sign-out says so and keeps the page", async () => {
    const fake = fakeAuth(authStatus());
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWorkspace(fake, queries);
    const user = userEvent.setup();
    queries.setQueryData(["leads"], [{ id: "l1" }]);

    fake.logout.mockImplementationOnce(async () => reply(500));
    await user.click(await screen.findByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Could not sign out.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Pipeline" })).toBeTruthy();

    fake.state.status = authStatus({ user: null });
    await user.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Pipeline" })).toBeNull();
    expect(queries.getQueryData(["leads"])).toBeUndefined();
    expect(fake.logout).toHaveBeenCalledTimes(2);
  });

  test("when the API cannot be reached the gate says so and asks again on Try again", async () => {
    const fake = fakeAuth(authStatus());
    fake.status.mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    renderGate(fake);
    expect((await screen.findByRole("alert")).textContent).toBe("Could not reach the API.");

    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Pipeline" })).toBeTruthy();
  });

  test("a stale ?setup= link is cleaned from the address even when the app shows", async () => {
    window.history.replaceState({}, "", "/leads?setup=ABCDEFGH23456723ABCD");
    const fake = fakeAuth(authStatus());
    renderGate(fake);
    await screen.findByRole("heading", { name: "Pipeline" });
    expect(window.location.search).toBe("");
    emptyBar();
  });
});

describe("set up validation", () => {
  test("a name of spaces is refused with a message and nothing is sent", async () => {
    emptyBar();
    const fake = fakeAuth(authStatus({ setupRequired: true, user: null }));
    renderGate(fake);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Name"), "   ");
    await user.type(screen.getByLabelText("Email"), "linda@loman.example");
    await user.type(screen.getByLabelText("Password"), "a long enough password");
    await user.type(screen.getByLabelText("Setup code"), "ABCDEFGH23456723ABCD");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByText("Enter a name.")).toBeTruthy();
    expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true");
    expect(fake.setup).not.toHaveBeenCalled();
  });
});
