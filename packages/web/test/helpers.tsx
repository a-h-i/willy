import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { AuthStatus, Me } from "@willy/shared";
import type { ReactElement } from "react";
import type { ApiClient } from "../src/api";
import { ClientProvider } from "../src/client-context";

/** Renders a screen with the given fake client and a fresh, non-retrying query cache. */
export function renderWithClient(
  ui: ReactElement,
  fake: object,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>{ui}</ClientProvider>
    </QueryClientProvider>,
  );
}

/** A minimal fetch-like response for fake client calls. */
export function reply(status: number, body?: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  };
}

export const TEST_USER: Me = {
  id: "0b1d6f4e-6a52-4c71-9a0e-3d2f8c1a7b01",
  name: "Linda Loman",
  email: "linda@loman.example",
  leadsLookedAt: null,
};

export const OTHER_USER: Me = {
  id: "5c3e9a10-2b47-4e8d-8f61-9a7d0c4e2b02",
  name: "Biff Loman",
  email: "biff@loman.example",
  leadsLookedAt: null,
};

/** A `GET /auth/status` body; signed in as `TEST_USER` unless overridden. */
export function authStatus(over: Partial<AuthStatus> = {}): AuthStatus {
  return {
    setupRequired: false,
    attachments: true,
    oidc: null,
    passwordLogin: true,
    user: TEST_USER,
    ...over,
  };
}

/** The fake client with its `auth` branch replaced; every other call goes to `fake`. */
export function withAuth(fake: object, auth: object): object {
  return new Proxy(fake, {
    get: (target, key, receiver) => (key === "auth" ? auth : Reflect.get(target, key, receiver)),
  });
}

/** The fake client answering `GET /auth/status` with a signed-in user. */
export function signedIn(fake: object, user: Me = TEST_USER): object {
  return withAuth(fake, { status: { $get: async () => reply(200, authStatus({ user })) } });
}
