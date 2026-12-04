import { describe, expect, mock, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { SourcesSection } from "../src/settings/sources/sources-section";
import { renderWithClient, reply } from "./helpers";

const ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const FILTERS = {
  maxTeamSize: 50,
  regionsInclude: [],
  regionsExclude: [],
  maxAgeDays: null,
  excludeStatuses: ["inactive"],
};

const source = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  name: "YC directory",
  kind: "yc",
  config: {},
  filters: FILTERS,
  filterVersion: 1,
  intervalMinutes: 1440,
  maxNewPerRun: 200,
  enabled: false,
  weight: 0.7,
  lastRun: null,
  pendingRun: null,
  ...overrides,
});

const COMPANY_ID = "0b8f5f0a-2c1e-4c55-8d1c-6c0a1f6f7a01";
const MANUAL = source({ name: "Manual", kind: "manual", enabled: true, weight: 1, recentAdds: [] });
const RECENT_ADD = {
  id: "9d2a7c11-5e0b-4a37-b0c4-3e7d1a9c2b22",
  domain: "acme-tools.io",
  at: new Date().toISOString(),
  by: { id: "3a6e9b44-7d10-4f5b-a8e2-5c1b0d4e6f33", name: "Ahmed" },
  outcome: "added",
  companyId: COMPANY_ID,
};

/** Renders `ui` inside a router, for panels that link to leads. */
function renderInRouter(ui: ReactElement, fake: object) {
  const root = createRootRoute({ component: () => ui });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  return renderWithClient(<RouterProvider router={router} />, fake);
}

const RANKING = {
  regions: { europe: 1, us_canada: 1, remote: 1, other: 1, unknown: 1 },
  teamSize: { "1-10": 1, "11-50": 1, "51-200": 1, "201+": 1, unknown: 1 },
  qualifyCutoff: 50,
};

function fakeSources(list: () => unknown[], overrides: Record<string, unknown> = {}) {
  return {
    sources: {
      $get: mock(async () => reply(200, list())),
      $post: mock(async () => reply(201, {})),
      ":id": {
        $put: mock(async () => reply(200, {})),
        $delete: mock(async () => reply(204)),
        run: { $post: mock(async () => reply(202, { jobId: ID })) },
      },
    },
    settings: {
      blocklist: {
        $get: mock(async () => reply(200, { domains: ["spam.io"] })),
        $put: mock(async () => reply(200, { domains: [] })),
      },
      ranking: { $get: mock(async () => reply(200, RANKING)) },
      llm: {
        $get: mock(async () =>
          reply(200, {
            qualify: { provider: "ollama", model: "qwen3:32b", fragment: "" },
            facts: { provider: "ollama", model: "qwen3:32b" },
          }),
        ),
        status: {
          $get: mock(async () =>
            reply(200, { qualify: { model: "qwen3:32b", queuedFits: 0, offeredBy: 1 } }),
          ),
        },
      },
    },
    signals: { "flag-counts": { $get: mock(async () => reply(200, {})) } },
    ...overrides,
  };
}

async function rowOf(name: string) {
  const item = (await screen.findByText(name)).closest("li");
  if (!item) throw new Error(`no row for ${name}`);
  return within(item);
}

async function openAddDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Add source" }));
  return within(await screen.findByRole("dialog", { name: "Add list source" }));
}

async function openEditForm(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click((await rowOf(name)).getByRole("button", { name: `Edit ${name}` }));
  return within(await screen.findByRole("form", { name: `Edit ${name}` }));
}

describe("sources section", () => {
  test("toggling enabled saves the source", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("YC directory")).getByRole("switch", { name: "Enabled YC directory" }),
    );

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { enabled: true },
    });
  });

  test("list source form rejects a missing domain column before posting", async () => {
    const fake = fakeSources(() => []);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.type(form.getByLabelText("Source name"), "Awesome list");
    await user.type(form.getByLabelText("URL"), "https://example.com/list.md");
    await user.type(form.getByLabelText("Name column"), "Company");
    await user.click(form.getByRole("button", { name: "Add source" }));

    const domain = form.getByLabelText("Domain column");
    await waitFor(() => expect(domain.getAttribute("aria-invalid")).toBe("true"));
    expect(document.activeElement).toBe(domain);
    expect(domain.getAttribute("aria-describedby")).toBeTruthy();
    expect(fake.sources.$post).not.toHaveBeenCalled();
  });

  test("a valid list source form posts the source", async () => {
    const fake = fakeSources(() => []);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.type(form.getByLabelText("Source name"), "Awesome list");
    await user.type(form.getByLabelText("URL"), "https://example.com/list.md");
    await user.type(form.getByLabelText("Name column"), "Company");
    await user.type(form.getByLabelText("Domain column"), "Site");
    await user.type(form.getByLabelText("Extra columns"), "Stage, Batch");
    await user.selectOptions(form.getByLabelText("Resolver"), "europeanremote");
    await user.click(form.getByRole("button", { name: "Add source" }));

    await waitFor(() => expect(fake.sources.$post).toHaveBeenCalledTimes(1));
    const [{ json }] = fake.sources.$post.mock.calls[0] as unknown as [
      { json: Record<string, unknown> },
    ];
    expect(json).toMatchObject({
      name: "Awesome list",
      config: {
        url: "https://example.com/list.md",
        format: "markdown",
        columns: { name: "Company", domain: "Site" },
        extraColumns: ["Stage", "Batch"],
        resolver: "europeanremote",
      },
    });
  });

  test("run now shows Queued from the refreshed list", async () => {
    let pendingRun: unknown = null;
    const fake = fakeSources(() => [source({ pendingRun })]);
    fake.sources[":id"].run.$post = mock(async () => {
      pendingRun = { state: "queued", since: new Date().toISOString() };
      return reply(202, { jobId: ID });
    });
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("YC directory")).getByRole("button", { name: "Run YC directory now" }),
    );

    expect(await screen.findByText("Queued")).toBeTruthy();
    expect(fake.sources[":id"].run.$post).toHaveBeenCalledWith({ param: { id: ID } });
  });

  test("a queued source shows Queued on a fresh render", async () => {
    const since = new Date().toISOString();
    renderWithClient(
      <SourcesSection />,
      fakeSources(() => [source({ pendingRun: { state: "queued", since } })]),
    );

    expect(await screen.findByText("Queued")).toBeTruthy();
  });

  test("a running source shows Running", async () => {
    const since = new Date(Date.now() - 3 * 60_000).toISOString();
    renderWithClient(
      <SourcesSection />,
      fakeSources(() => [source({ pendingRun: { state: "running", since } })]),
    );

    expect(await screen.findByText("Running")).toBeTruthy();
  });

  test("last run shows top drop reasons", async () => {
    const startedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const fake = fakeSources(() => [
      source({
        lastRun: {
          startedAt,
          finishedAt: startedAt,
          found: 40,
          dropped: 20,
          created: 15,
          merged: 5,
          dropReasons: { too_big: 9, inactive: 6, region: 3, tiny: 1 },
        },
      }),
    ]);
    renderWithClient(<SourcesSection />, fake);

    const text = (await screen.findByText(/found 40/)).textContent ?? "";
    expect(text).toContain("2h ago");
    expect(text).toContain("dropped 20 (too_big ×9, inactive ×6, region ×3)");
    expect(text).not.toContain("tiny");
    expect(text).toContain("new 15 / merged 5");
  });

  test("edit panel saves hours as minutes and an empty team size as no limit", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    await user.clear(form.getByLabelText("Interval (hours)"));
    await user.type(form.getByLabelText("Interval (hours)"), "6");
    await user.clear(form.getByLabelText("Max team size"));
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { intervalMinutes: 360, filters: { ...FILTERS, maxTeamSize: null } },
    });
  });

  test("editing the weight saves it with the other fields", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    expect((form.getByLabelText("Weight") as HTMLInputElement).value).toBe("0.7");
    await user.clear(form.getByLabelText("Weight"));
    await user.type(form.getByLabelText("Weight"), "0.3");
    await user.type(form.getByLabelText("Name"), " 2");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { name: "YC directory 2", weight: 0.3 },
    });
  });

  test("a weight outside 0 to 1 shows under the field and does not save", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    const input = form.getByLabelText("Weight");
    await user.clear(input);
    await user.type(input, "3");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(input.getAttribute("aria-invalid")).toBe("true"));
    const described = (input.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent)
      .join(" ");
    expect(described).toContain("Use a number from 0 to 1");
    expect(fake.sources[":id"].$put).not.toHaveBeenCalled();
  });

  test("saving only the name sends only the name", async () => {
    const fake = fakeSources(() => [source({ intervalMinutes: 100 })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    await user.type(form.getByLabelText("Name"), " 2");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { name: "YC directory 2" },
    });
  });

  test("a TED source saves its max new per run and keeps its config", async () => {
    const config = {
      roles: ["buyer", "winner"],
      cpv: ["72400000"],
      keywords: { en: ["hosting"] },
      countries: ["RO", "GR", "IE"],
    };
    const fake = fakeSources(() => [source({ name: "TED (RO, GR, IE)", kind: "ted", config })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "TED (RO, GR, IE)");
    await user.clear(form.getByLabelText("Max new per run"));
    await user.type(form.getByLabelText("Max new per run"), "5");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { maxNewPerRun: 5 },
    });
  });

  const TENDER = {
    roles: ["buyer", "winner"],
    cpv: ["72400000"],
    keywords: { en: ["hosting"] },
  };
  const TED = { ...TENDER, countries: ["RO", "GR"] };

  test("a TED source edits countries, roles, CPV codes and keywords and saves them", async () => {
    const fake = fakeSources(() => [source({ name: "TED", kind: "ted", config: TED })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "TED");
    await user.clear(form.getByLabelText("Countries"));
    await user.type(form.getByLabelText("Countries"), "ro, ie");
    await user.click(form.getByRole("checkbox", { name: "Winner" }));
    await user.clear(form.getByLabelText("CPV codes"));
    await user.type(form.getByLabelText("CPV codes"), "72400000, 72500000");
    await user.type(form.getByLabelText("Keywords (ro)"), "servicii cloud");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: {
        config: {
          countries: ["RO", "IE"],
          roles: ["buyer"],
          cpv: ["72400000", "72500000"],
          keywords: { en: ["hosting"], ro: ["servicii cloud"] },
        },
      },
    });
  });

  test("a CPV code of 7 digits shows the error before saving", async () => {
    const fake = fakeSources(() => [source({ name: "TED", kind: "ted", config: TED })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "TED");
    await user.clear(form.getByLabelText("CPV codes"));
    await user.type(form.getByLabelText("CPV codes"), "7240000");
    await user.click(form.getByRole("button", { name: "Save" }));

    expect(await form.findByText("CPV codes are 8 digits.")).toBeTruthy();
    expect(fake.sources[":id"].$put).not.toHaveBeenCalled();
  });

  test("unticking both roles shows the error", async () => {
    const fake = fakeSources(() => [source({ name: "TED", kind: "ted", config: TED })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "TED");
    await user.click(form.getByRole("checkbox", { name: "Buyer" }));
    await user.click(form.getByRole("checkbox", { name: "Winner" }));
    await user.click(form.getByRole("button", { name: "Save" }));

    expect(await form.findByText("Pick at least one role.")).toBeTruthy();
    expect(fake.sources[":id"].$put).not.toHaveBeenCalled();
  });

  test("the UK forms have no countries field and show the OGL line", async () => {
    const fake = fakeSources(() => [source({ name: "FTS", kind: "uk_fts", config: TENDER })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "FTS");
    expect(form.queryByLabelText("Countries")).toBeNull();
    expect(form.getByLabelText("CPV codes")).toBeTruthy();
    expect(
      form.getByText(
        "Contains public sector information licensed under the Open Government Licence v3.0.",
      ),
    ).toBeTruthy();
  });

  test("the TED form shows its reuse line", async () => {
    const fake = fakeSources(() => [source({ name: "TED", kind: "ted", config: TED })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "TED");
    expect(
      form.getByText("Notices from TED, reused under Commission Decision 2011/833/EU."),
    ).toBeTruthy();
  });

  test("a tender source's max new per run edits and saves like other sources'", async () => {
    const fake = fakeSources(() => [source({ name: "CF", kind: "uk_cf", config: TENDER })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "CF");
    await user.clear(form.getByLabelText("Max new per run"));
    await user.type(form.getByLabelText("Max new per run"), "40");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { maxNewPerRun: 40 },
    });
  });

  test("saving a UK config sends no countries", async () => {
    const fake = fakeSources(() => [source({ name: "FTS", kind: "uk_fts", config: TENDER })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "FTS");
    await user.clear(form.getByLabelText("CPV codes"));
    await user.type(form.getByLabelText("CPV codes"), "72500000");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: {
        config: { roles: ["buyer", "winner"], cpv: ["72500000"], keywords: { en: ["hosting"] } },
      },
    });
  });

  test("clearing a language's keywords drops that language", async () => {
    const fake = fakeSources(() => [source({ name: "TED", kind: "ted", config: TED })]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "TED");
    await user.clear(form.getByLabelText("Keywords (en)"));
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { config: { ...TED, keywords: {} } },
    });
  });

  test("an API refusal of a config field shows under that field", async () => {
    const fake = fakeSources(() => [source({ name: "TED", kind: "ted", config: TED })]);
    fake.sources[":id"].$put = mock(async () =>
      reply(400, {
        error: "invalid_request",
        issues: [
          { path: ["config", "countries", 0], message: "Countries are two capital letters." },
        ],
      }),
    );
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "TED");
    await user.type(form.getByLabelText("Name"), "x");
    await user.click(form.getByRole("button", { name: "Save" }));

    const countries = form.getByLabelText("Countries");
    await waitFor(() => expect(countries.getAttribute("aria-describedby")).toBeTruthy());
    const errorId = countries.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(errorId)?.textContent).toBe(
      "Countries are two capital letters.",
    );
  });

  test("saving without changes sends nothing", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    await user.click(form.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("No changes")).toBeTruthy();
    expect(fake.sources[":id"].$put).not.toHaveBeenCalled();
  });

  test("an invalid interval is reported against the interval field", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    await user.clear(form.getByLabelText("Interval (hours)"));
    await user.type(form.getByLabelText("Interval (hours)"), "0");
    await user.click(form.getByRole("button", { name: "Save" }));

    const interval = form.getByLabelText("Interval (hours)");
    await waitFor(() => expect(interval.getAttribute("aria-invalid")).toBe("true"));
    expect(document.activeElement).toBe(interval);
    expect(form.getByText("Enter hours from 0.02 to 8760.")).toBeTruthy();
    expect(fake.sources[":id"].$put).not.toHaveBeenCalled();
  });

  test("an interval over a year is reported in hours", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    await user.clear(form.getByLabelText("Interval (hours)"));
    await user.type(form.getByLabelText("Interval (hours)"), "9000");
    await user.click(form.getByRole("button", { name: "Save" }));

    expect(await form.findByText("Enter hours from 0.02 to 8760.")).toBeTruthy();
    expect(fake.sources[":id"].$put).not.toHaveBeenCalled();
  });

  test("a request that throws shows the unreachable message", async () => {
    const fake = fakeSources(() => [source()]);
    fake.sources[":id"].run.$post = mock(async () => {
      throw new Error("network");
    });
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("YC directory")).getByRole("button", { name: "Run YC directory now" }),
    );

    expect(await screen.findByText("Could not reach the API.")).toBeTruthy();
  });

  test("the toggle shows checked after the refetch", async () => {
    let enabled = false;
    const fake = fakeSources(() => [source({ enabled })]);
    fake.sources[":id"].$put = mock(async () => {
      enabled = true;
      return reply(200, {});
    });
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("YC directory")).getByRole("switch", { name: "Enabled YC directory" }),
    );

    const toggle = (await rowOf("YC directory")).getByRole("switch", {
      name: "Enabled YC directory",
    });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  test("blocklist save is disabled while the list has not loaded", async () => {
    const fake = fakeSources(() => []);
    fake.settings.blocklist.$get = mock(async () => reply(500, {}));
    renderWithClient(<SourcesSection />, fake);

    expect(await screen.findByText("Could not load the blocklist.")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Save blocklist" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(fake.settings.blocklist.$put).not.toHaveBeenCalled();
  });

  test("the blocklist cannot be edited until it has loaded", async () => {
    const fake = fakeSources(() => []);
    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.settings.blocklist.$get = mock(async () => {
      await pending;
      return reply(200, { domains: ["spam.io"] });
    });
    renderWithClient(<SourcesSection />, fake);
    const box = (await screen.findByLabelText("Blocked domains")) as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);

    release();
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.value).toBe("spam.io");
  });

  test("a taken name shows an inline error", async () => {
    const fake = fakeSources(() => [source()]);
    fake.sources[":id"].$put = mock(async () => reply(409, { error: "name_taken" }));
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    await user.type(form.getByLabelText("Name"), " 2");
    await user.click(form.getByRole("button", { name: "Save" }));

    const name = form.getByLabelText("Name");
    await waitFor(() => expect(name.getAttribute("aria-invalid")).toBe("true"));
    expect(await screen.findByText("Name is already taken.")).toBeTruthy();
  });

  test("only list sources can be deleted", async () => {
    const list = source({
      id: "7f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11",
      name: "Awesome list",
      kind: "list",
      config: {
        url: "https://example.com/l.md",
        format: "markdown",
        columns: { name: "n", domain: "d" },
        extraColumns: [],
      },
    });
    const fake = fakeSources(() => [source(), list]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Awesome list")).getByRole("button", { name: "Delete Awesome list" }),
    );
    expect(fake.sources[":id"].$delete).not.toHaveBeenCalled();
    expect(
      (await rowOf("YC directory")).queryByRole("button", { name: "Delete YC directory" }),
    ).toBeNull();
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Awesome list" })).getByRole(
        "button",
        { name: "Delete source" },
      ),
    );

    await waitFor(() => expect(fake.sources[":id"].$delete).toHaveBeenCalledTimes(1));
  });

  test("Add source opens a dialog and a created source appears in the list", async () => {
    let created = false;
    const fake = fakeSources(() =>
      created ? [source({ name: "Awesome list", kind: "list" })] : [],
    );
    fake.sources.$post = mock(async () => {
      created = true;
      return reply(201, {});
    });
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    expect(screen.queryByRole("dialog")).toBeNull();
    const form = await openAddDialog(user);
    await user.type(form.getByLabelText("Source name"), "Awesome list");
    await user.type(form.getByLabelText("URL"), "https://example.com/list.md");
    await user.type(form.getByLabelText("Name column"), "Company");
    await user.type(form.getByLabelText("Domain column"), "Site");
    await user.click(form.getByRole("button", { name: "Add source" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(await rowOf("Awesome list")).toBeTruthy();
  });

  test("a failed add keeps the dialog open and shows the API's lines", async () => {
    const fake = fakeSources(() => []);
    fake.sources.$post = mock(async () => reply(409, { error: "name_taken" }));
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openAddDialog(user);
    await user.type(form.getByLabelText("Source name"), "Awesome list");
    await user.type(form.getByLabelText("URL"), "https://example.com/list.md");
    await user.type(form.getByLabelText("Name column"), "Company");
    await user.type(form.getByLabelText("Domain column"), "Site");
    await user.click(form.getByRole("button", { name: "Add source" }));

    expect(await screen.findByText("Name is already taken.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Add list source" })).toBeTruthy();
  });

  test("an unsaved source edit reports itself and clears when the form closes", async () => {
    const onUnsavedChange = mock((_: boolean) => {});
    renderWithClient(
      <SourcesSection onUnsavedChange={onUnsavedChange} />,
      fakeSources(() => [source()]),
    );
    const user = userEvent.setup();

    const form = await openEditForm(user, "YC directory");
    await user.type(form.getByLabelText("Name"), "x");
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(true));
    await user.click(form.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(false));
  });

  test("an unsaved blocklist reports itself", async () => {
    const onUnsavedChange = mock((_: boolean) => {});
    renderWithClient(
      <SourcesSection onUnsavedChange={onUnsavedChange} />,
      fakeSources(() => [source()]),
    );
    const user = userEvent.setup();

    const box = await screen.findByLabelText("Blocked domains");
    await waitFor(() => expect((box as HTMLTextAreaElement).disabled).toBe(false));
    await user.type(box, "x.example");
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(true));
  });

  test("Edit opens the form inside the row and Cancel closes it", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const row = await rowOf("YC directory");
    expect(screen.queryByRole("form", { name: "Edit YC directory" })).toBeNull();
    await user.click(row.getByRole("button", { name: "Edit YC directory" }));
    const form = row.getByRole("form", { name: "Edit YC directory" });
    expect(form).toBeTruthy();

    await user.click(within(form).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("form", { name: "Edit YC directory" })?.textContent,
      ).toBeUndefined(),
    );
  });

  test("a row lists its kind and interval", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesSection />, fake);

    const row = await rowOf("YC directory");
    expect(row.getByText("yc")).toBeTruthy();
    expect(row.getByText("every 24 h")).toBeTruthy();
    expect(row.getByText("never")).toBeTruthy();
  });

  test("the Manual source row has no switch, Run now or Delete", async () => {
    const fake = fakeSources(() => [MANUAL]);
    renderWithClient(<SourcesSection />, fake);

    const row = await rowOf("Manual");
    expect(row.getByText("manual")).toBeTruthy();
    expect(row.queryByText(/^every /)).toBeNull();
    expect(screen.queryByLabelText("Enabled Manual")).toBeNull();
    expect(screen.queryByLabelText("Run Manual now")).toBeNull();
    expect(screen.queryByLabelText("Delete Manual")).toBeNull();
  });

  test("the Manual row opens Add company and refreshes the list after an add", async () => {
    let adds: unknown[] = [];
    const post = mock(async () => {
      adds = [RECENT_ADD];
      return reply(201, { companyId: COMPANY_ID, runId: ID });
    });
    const base = fakeSources(() => [{ ...MANUAL, recentAdds: adds }]);
    const companies = { $post: post };
    const fake = {
      ...base,
      sources: { ...base.sources, ":id": { ...base.sources[":id"], companies } },
    };
    renderInRouter(<SourcesSection />, fake);
    const user = userEvent.setup();

    await user.click((await rowOf("Manual")).getByRole("button", { name: "Open Manual" }));
    const form = within(await screen.findByRole("form", { name: "Add company" }));
    await user.type(form.getByLabelText("Domain"), "acme-tools.io");
    await user.click(form.getByRole("button", { name: "Add company" }));

    const recent = await screen.findByRole("list", { name: "Recent adds" });
    expect(within(recent).getByText("acme-tools.io")).toBeTruthy();
    expect(fake.sources.$get).toHaveBeenCalledTimes(2);
  });

  test("Cancel closes the Add source dialog without posting", async () => {
    const fake = fakeSources(() => []);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const form = await openAddDialog(user);
    await user.click(form.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.sources.$post).not.toHaveBeenCalled();
  });

  test("Cancel in the delete dialog keeps the source", async () => {
    const list = source({ name: "Awesome list", kind: "list" });
    const fake = fakeSources(() => [list]);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Awesome list")).getByRole("button", { name: "Delete Awesome list" }),
    );
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Awesome list" })).getByRole(
        "button",
        { name: "Cancel" },
      ),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.sources[":id"].$delete).not.toHaveBeenCalled();
  });

  test("deleting a built-in source reports it", async () => {
    const list = source({ name: "Awesome list", kind: "list" });
    const fake = fakeSources(() => [list]);
    fake.sources[":id"].$delete = mock(async () => reply(409, {}));
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Awesome list")).getByRole("button", { name: "Delete Awesome list" }),
    );
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Awesome list" })).getByRole(
        "button",
        { name: "Delete source" },
      ),
    );

    expect(await screen.findByText("Awesome list is a built-in source.")).toBeTruthy();
  });

  test("after a delete, focus moves to the next row's toggle, else the previous, else the list", async () => {
    const list = (name: string, id: string) =>
      source({
        id,
        name,
        kind: "list",
        config: {
          url: "https://example.com/l.md",
          format: "markdown",
          columns: { name: "n", domain: "d" },
          extraColumns: [],
        },
      });
    let rows = [list("Alpha list", "a"), list("Beta list", "b"), list("Gamma list", "c")];
    const fake = fakeSources(() => rows);
    fake.sources[":id"].$delete = mock(async (...args: unknown[]) => {
      const { param } = args[0] as { param: { id: string } };
      rows = rows.filter((r) => r.id !== param.id);
      return reply(204);
    });
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();
    const remove = async (name: string) => {
      await user.click((await rowOf(name)).getByRole("button", { name: `Delete ${name}` }));
      await user.click(
        within(await screen.findByRole("dialog", { name: `Delete ${name}` })).getByRole("button", {
          name: "Delete source",
        }),
      );
    };

    await remove("Beta list");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Gamma list" })),
    );
    await remove("Gamma list");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Alpha list" })),
    );
    await remove("Alpha list");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("list", { name: "Sources" })),
    );
  });

  test("blocklist saves one trimmed domain per line", async () => {
    const fake = fakeSources(() => []);
    renderWithClient(<SourcesSection />, fake);
    const user = userEvent.setup();

    const box = await screen.findByLabelText("Blocked domains");
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe("spam.io"));
    await user.type(box, "{enter}  Bad.com  {enter}{enter}");
    await user.click(screen.getByRole("button", { name: "Save blocklist" }));

    await waitFor(() => expect(fake.settings.blocklist.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.blocklist.$put).toHaveBeenCalledWith({
      json: { domains: ["spam.io", "bad.com"] },
    });
  });
});
