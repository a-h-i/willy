import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SourcesScreen } from "../src/routes/sources";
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
  lastRun: null,
  ...overrides,
});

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
          reply(200, { qualify: { provider: "ollama", model: "qwen3:32b", fragment: "" } }),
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

describe("sources screen", () => {
  test("toggling enabled saves the source", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("checkbox", { name: "Enable YC directory" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { enabled: true },
    });
  });

  test("list source form rejects a missing domain column before posting", async () => {
    const fake = fakeSources(() => []);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();
    const form = within(await screen.findByRole("form", { name: "Add list source" }));

    await user.type(form.getByLabelText("Source name"), "Awesome list");
    await user.type(form.getByLabelText("URL"), "https://example.com/list.md");
    await user.type(form.getByLabelText("Name column"), "Company");
    await user.click(form.getByRole("button", { name: "Add source" }));

    expect(
      await screen.findByText(/config\.columns\.domain/, { selector: ".field-error" }),
    ).toBeTruthy();
    expect(fake.sources.$post).not.toHaveBeenCalled();
  });

  test("a valid list source form posts the source", async () => {
    const fake = fakeSources(() => []);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();
    const form = within(await screen.findByRole("form", { name: "Add list source" }));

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

  test("run now shows the queued state", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Run YC directory now" }));

    expect(await screen.findByText("queued")).toBeTruthy();
    expect(fake.sources[":id"].run.$post).toHaveBeenCalledWith({ param: { id: ID } });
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
    renderWithClient(<SourcesScreen />, fake);

    const text = (await screen.findByText(/found 40/)).textContent ?? "";
    expect(text).toContain("2h ago");
    expect(text).toContain("dropped 20 (too_big ×9, inactive ×6, region ×3)");
    expect(text).not.toContain("tiny");
    expect(text).toContain("new 15 / merged 5");
  });

  test("edit panel saves hours as minutes and an empty team size as no limit", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit YC directory" }));
    const form = within(screen.getByRole("form", { name: "Edit YC directory" }));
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

  test("saving only the name sends only the name", async () => {
    const fake = fakeSources(() => [source({ intervalMinutes: 100 })]);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit YC directory" }));
    const form = within(screen.getByRole("form", { name: "Edit YC directory" }));
    await user.type(form.getByLabelText("Name"), " 2");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: ID },
      json: { name: "YC directory 2" },
    });
  });

  test("saving without changes sends nothing", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit YC directory" }));
    await user.click(
      within(screen.getByRole("form", { name: "Edit YC directory" })).getByRole("button", {
        name: "Save",
      }),
    );

    expect(await screen.findByText("No changes")).toBeTruthy();
    expect(fake.sources[":id"].$put).not.toHaveBeenCalled();
  });

  test("an invalid interval is reported against the interval field", async () => {
    const fake = fakeSources(() => [source()]);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit YC directory" }));
    const form = within(screen.getByRole("form", { name: "Edit YC directory" }));
    await user.clear(form.getByLabelText("Interval (hours)"));
    await user.type(form.getByLabelText("Interval (hours)"), "0");
    await user.click(form.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/^Interval \(hours\):/)).toBeTruthy();
    expect(fake.sources[":id"].$put).not.toHaveBeenCalled();
  });

  test("the queued marker clears when a newer run starts", async () => {
    let lastRun: unknown = null;
    const fake = fakeSources(() => [source({ lastRun })]);
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Run YC directory now" }));
    expect(await screen.findByText("queued")).toBeTruthy();

    const startedAt = new Date().toISOString();
    lastRun = {
      startedAt,
      finishedAt: null,
      found: 0,
      dropped: 0,
      created: 0,
      merged: 0,
      dropReasons: {},
    };
    await user.click(screen.getByRole("checkbox", { name: "Enable YC directory" }));

    await waitFor(() => expect(screen.queryByText("queued")).toBeNull());
  });

  test("a request that throws shows the unreachable message", async () => {
    const fake = fakeSources(() => [source()]);
    fake.sources[":id"].run.$post = mock(async () => {
      throw new Error("network");
    });
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Run YC directory now" }));

    expect(await screen.findByText("Could not reach the API.")).toBeTruthy();
  });

  test("the toggle shows checked after the refetch", async () => {
    let enabled = false;
    const fake = fakeSources(() => [source({ enabled })]);
    fake.sources[":id"].$put = mock(async () => {
      enabled = true;
      return reply(200, {});
    });
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("checkbox", { name: "Enable YC directory" }));

    await waitFor(() =>
      expect(
        (screen.getByRole("checkbox", { name: "Enable YC directory" }) as HTMLInputElement).checked,
      ).toBe(true),
    );
  });

  test("blocklist save is disabled while the list has not loaded", async () => {
    const fake = fakeSources(() => []);
    fake.settings.blocklist.$get = mock(async () => reply(500, {}));
    renderWithClient(<SourcesScreen />, fake);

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
    renderWithClient(<SourcesScreen />, fake);
    const box = (await screen.findByLabelText("Blocked domains")) as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);

    release();
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.value).toBe("spam.io");
  });

  test("a taken name shows an inline error", async () => {
    const fake = fakeSources(() => [source()]);
    fake.sources[":id"].$put = mock(async () => reply(409, { error: "name_taken" }));
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit YC directory" }));
    await user.type(screen.getByLabelText("Name"), " 2");
    await user.click(
      within(screen.getByRole("form", { name: "Edit YC directory" })).getByRole("button", {
        name: "Save",
      }),
    );

    expect(await screen.findByText("name: already taken")).toBeTruthy();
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
    renderWithClient(<SourcesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Delete Awesome list" }));
    expect(fake.sources[":id"].$delete).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Delete YC directory" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Confirm delete Awesome list" }));

    await waitFor(() => expect(fake.sources[":id"].$delete).toHaveBeenCalledTimes(1));
  });

  test("blocklist saves one trimmed domain per line", async () => {
    const fake = fakeSources(() => []);
    renderWithClient(<SourcesScreen />, fake);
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
