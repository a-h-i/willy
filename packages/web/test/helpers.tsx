import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import type { ApiClient } from "../src/api";
import { ClientProvider } from "../src/client-context";

/** Renders a screen with the given fake client and a fresh, non-retrying query cache. */
export function renderWithClient(ui: ReactElement, fake: object) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>{ui}</ClientProvider>
    </QueryClientProvider>,
  );
}

/** A minimal fetch-like response for fake client calls. */
export function reply(status: number, body?: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}
