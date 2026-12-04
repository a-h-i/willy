import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ManualAdd, SourceView } from "@willy/shared";
import type { ApiClient } from "../src/api";
import { ClientProvider } from "../src/client-context";
import { ManualSourcePanel } from "../src/settings/sources/manual-source";
import { reply } from "./helpers";

type ManualView = Extract<SourceView, { kind: "manual" }>;

const SOURCE_ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const COMPANY_ID = "0b8f5f0a-2c1e-4c55-8d1c-6c0a1f6f7a01";
const RUN_ID = "9d2a7c11-5e0b-4a37-b0c4-3e7d1a9c2b22";
const USER_ID = "3a6e9b44-7d10-4f5b-a8e2-5c1b0d4e6f33";

const manual = (recentAdds: ManualAdd[] = []): ManualView => ({
  id: SOURCE_ID,
  name: "Manual",
  kind: "manual",
  config: {},
  filters: {
    maxTeamSize: 50,
    regionsInclude: [],
    regionsExclude: [],
    maxAgeDays: null,
    excludeStatuses: [],
  },
  filterVersion: 1,
  intervalMinutes: 1440,
  maxNewPerRun: 200,
  enabled: true,
  weight: 1,
  lastRun: null,
  pendingRun: null,
  recentAdds,
});

const add = (over: Partial<ManualAdd>): ManualAdd => ({
  id: crypto.randomUUID(),
  domain: "acme-tools.io",
  at: new Date(Date.now() - 5 * 60_000).toISOString(),
  by: { id: USER_ID, name: "Ahmed" },
  outcome: "added",
  companyId: COMPANY_ID,
  ...over,
});

async function renderPanel(
  post: ReturnType<typeof mock>,
  source = manual(),
  extra: {
    onAdded?: () => Promise<unknown>;
    onSaved?: () => Promise<unknown>;
    put?: ReturnType<typeof mock>;
    onUnsavedChange?: (u: boolean) => void;
  } = {},
) {
  const fake = {
    sources: {
      ":id": { companies: { $post: post }, $put: extra.put ?? mock(async () => reply(200, {})) },
    },
  };
  const onAdded = extra.onAdded ?? mock(async () => {});
  const root = createRootRoute({
    component: () => (
      <ManualSourcePanel
        source={source}
        onAdded={onAdded}
        onSaved={extra.onSaved ?? mock(async () => {})}
        onUnsavedChange={extra.onUnsavedChange}
      />
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ClientProvider client={fake as unknown as ApiClient}>
        <RouterProvider router={router} />
      </ClientProvider>
    </QueryClientProvider>,
  );
  const form = within(await screen.findByRole("form", { name: "Add company" }));
  return { form, onAdded };
}

describe("manual source panel", () => {
  test("the weight saves on its own", async () => {
    const put = mock(async () => reply(200, {}));
    const onSaved = mock(async () => {});
    await renderPanel(
      mock(async () => reply(201, {})),
      manual(),
      { put, onSaved },
    );
    const user = userEvent.setup();

    const weight = within(await screen.findByRole("form", { name: "Manual weight" }));
    expect((weight.getByLabelText("Weight") as HTMLInputElement).value).toBe("1");
    await user.clear(weight.getByLabelText("Weight"));
    await user.type(weight.getByLabelText("Weight"), "0.4");
    await user.click(weight.getByRole("button", { name: "Save weight" }));

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith({ param: { id: SOURCE_ID }, json: { weight: 0.4 } }),
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  test("a weight outside 0 to 1 is refused under the field", async () => {
    const put = mock(async () => reply(200, {}));
    await renderPanel(
      mock(async () => reply(201, {})),
      manual(),
      { put },
    );
    const user = userEvent.setup();

    const weight = within(await screen.findByRole("form", { name: "Manual weight" }));
    await user.clear(weight.getByLabelText("Weight"));
    await user.type(weight.getByLabelText("Weight"), "3");
    await user.click(weight.getByRole("button", { name: "Save weight" }));

    expect(await screen.findByText("Use a number from 0 to 1")).toBeTruthy();
    expect(put).not.toHaveBeenCalled();
  });

  test("an invalid domain is refused under the field before sending", async () => {
    const post = mock(async () => reply(201, {}));
    const { form } = await renderPanel(post);
    const user = userEvent.setup();

    await user.type(form.getByLabelText("Domain"), "github.com");
    await user.click(form.getByRole("button", { name: "Add company" }));

    expect(await screen.findByText(/hosts many companies/)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });

  test("an add sends the normalised domain and confirms with a link", async () => {
    const post = mock(async () => reply(201, { companyId: COMPANY_ID, runId: RUN_ID }));
    const { form, onAdded } = await renderPanel(post);
    const user = userEvent.setup();

    await user.type(form.getByLabelText("Domain"), "https://www.acme-tools.io/x");
    await user.click(form.getByRole("button", { name: "Add company" }));

    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith({
      param: { id: SOURCE_ID },
      json: { domain: "acme-tools.io" },
    });
    expect((form.getByLabelText("Domain") as HTMLInputElement).value).toBe("");
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Added acme-tools.io.");
    expect(within(status).getByRole("link").getAttribute("href")).toBe(`/leads/${COMPANY_ID}`);
  });

  test("a known domain shows where it was found and links its lead", async () => {
    const post = mock(async () =>
      reply(400, {
        error: "refused",
        issues: [
          {
            path: ["domain"],
            code: "exists",
            message: "Already found by YC directory.",
            companyId: COMPANY_ID,
          },
        ],
      }),
    );
    const { form } = await renderPanel(post);
    const user = userEvent.setup();

    await user.type(form.getByLabelText("Domain"), "acme-tools.io");
    await user.click(form.getByRole("button", { name: "Add company" }));

    expect(await screen.findByText("Already found by YC directory.")).toBeTruthy();
    expect(form.getByRole("link", { name: "Open the lead" }).getAttribute("href")).toBe(
      `/leads/${COMPANY_ID}`,
    );
  });

  test("a blocklisted domain shows the refusal under the field", async () => {
    const post = mock(async () =>
      reply(400, {
        error: "refused",
        issues: [{ path: ["domain"], code: "blocklisted", message: "On your domain blocklist." }],
      }),
    );
    const { form } = await renderPanel(post);
    const user = userEvent.setup();

    await user.type(form.getByLabelText("Domain"), "spam.io");
    await user.click(form.getByRole("button", { name: "Add company" }));

    expect(await screen.findByText("On your domain blocklist.")).toBeTruthy();
    expect(form.queryByRole("link", { name: "Open the lead" })).toBeNull();
  });

  test("recent adds list domain, outcome, who and when", async () => {
    const recent = [
      add({ domain: "acme-tools.io" }),
      add({ domain: "known.io", outcome: "exists", companyId: null }),
      add({ domain: "spam.io", outcome: "blocklisted", companyId: null, by: null }),
    ];
    await renderPanel(
      mock(async () => reply(201, {})),
      manual(recent),
    );

    const rows = within(screen.getByRole("list", { name: "Recent adds" })).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("acme-tools.io");
    expect(rows[0]?.textContent).toContain("added");
    expect(rows[0]?.textContent).toContain("Ahmed");
    expect(rows[0]?.textContent).toContain("5m ago");
    expect(
      within(rows[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe(`/leads/${COMPANY_ID}`);
    expect(rows[1]?.textContent).toContain("known.io");
    expect(rows[1]?.textContent).toContain("already found");
    expect(rows[2]?.textContent).toContain("on blocklist");
    expect(rows[2]?.textContent).toContain("by a removed user");
  });

  test("a typed domain reports itself unsaved until it is added", async () => {
    const post = mock(async () => reply(201, { companyId: COMPANY_ID, runId: RUN_ID }));
    const onUnsavedChange = mock((_u: boolean) => {});
    const { form } = await renderPanel(post, manual(), { onUnsavedChange });
    const user = userEvent.setup();

    await user.type(form.getByLabelText("Domain"), "acme-tools.io");
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(true));

    await user.click(form.getByRole("button", { name: "Add company" }));
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(false));
  });
});
