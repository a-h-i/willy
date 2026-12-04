import { describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ServicesSection } from "../src/offer/services/services-section";
import { renderWithClient, reply } from "./helpers";

const service = (overrides: Record<string, unknown> = {}) => ({
  slug: "web-design",
  name: "Web design",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: false,
  activatedAt: null,
  rules: [],
  llmThreshold: 25,
  updatedAt: "2026-12-01T09:30:00.000Z",
  updatedBy: null,
  updatedVia: null,
  profiles: [],
  ...overrides,
});

const activated = (overrides: Record<string, unknown> = {}) =>
  service({ active: true, activatedAt: "2026-01-01T00:00:00.000Z", ...overrides });

function fakeServices(overrides: Record<string, unknown> = {}) {
  return {
    companies: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
    services: {
      $get: mock(async () => reply(200, [])),
      $post: mock(async () => reply(201, {})),
      export: { $get: mock(async () => reply(200, {})) },
      import: { $post: mock(async () => reply(200, { created: 0, updated: 0 })) },
      ":slug": {
        $patch: mock(async () => reply(200, {})),
        $delete: mock(async () => reply(204)),
        state: { $post: mock(async () => reply(200, {})) },
        rules: { preview: { $post: mock(async () => reply(200, {})) } },
        requalify: { $post: mock(async () => reply(200, { queued: 0, skipped: [] })) },
      },
      ...overrides,
    },
  };
}

async function rowOf(name: string) {
  const item = (await screen.findByText(name)).closest("li");
  if (!item) throw new Error(`no row for ${name}`);
  return within(item);
}

type User = ReturnType<typeof userEvent.setup>;

async function expand(user: User, name: string) {
  await user.click(await screen.findByRole("button", { name }));
  return within(await screen.findByRole("tabpanel"));
}

async function startEdit(user: User, name: string) {
  const panel = await expand(user, name);
  await user.click(panel.getByRole("button", { name: `Edit ${name}` }));
  return panel;
}

async function openRules(user: User, name: string, rules = 0) {
  await expand(user, name);
  await user.click(screen.getByRole("tab", { name: `Rules · ${rules}` }));
  return within(await screen.findByRole("tabpanel"));
}

async function openAddDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Add service" }));
  return within(await screen.findByRole("dialog", { name: "Add service" }));
}

describe("services section", () => {
  test("the add form rejects an invalid slug before submitting", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.type(form.getByLabelText("Slug"), "Not A Slug");
    await user.type(form.getByLabelText("Name"), "Web design");
    await user.click(form.getByRole("button", { name: "Add service" }));

    const slug = form.getByLabelText("Slug");
    await waitFor(() => expect(slug.getAttribute("aria-invalid")).toBe("true"));
    expect(slug.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.activeElement).toBe(slug);
    expect(fake.services.$post).not.toHaveBeenCalled();
  });

  test("a valid form creates the service with its tags and closes", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.type(form.getByLabelText("Slug"), "web-design");
    await user.type(form.getByLabelText("Name"), "Web design");
    await user.type(form.getByLabelText("Target signals"), "old site{enter} no cta,");
    await user.click(form.getByRole("button", { name: "Add service" }));

    await waitFor(() => expect(fake.services.$post).toHaveBeenCalledTimes(1));
    expect(fake.services.$post).toHaveBeenCalledWith({
      json: {
        slug: "web-design",
        name: "Web design",
        pitch: "",
        priceNotes: "",
        targetSignals: ["old site", "no cta"],
        disqualifiers: [],
        priorityWeight: 0.5,
        rules: [],
        llmThreshold: 25,
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
  });

  test("a taken slug shows under the Slug field and keeps the dialog", async () => {
    const fake = fakeServices({ $post: mock(async () => reply(409, {})) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.type(form.getByLabelText("Slug"), "web-design");
    await user.type(form.getByLabelText("Name"), "Web design");
    await user.click(form.getByRole("button", { name: "Add service" }));

    expect(await form.findByText("Slug is already taken.")).toBeTruthy();
    expect(form.getByLabelText("Slug").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("dialog", { name: "Add service" })).toBeTruthy();
  });

  test("a taken name shows under the Name field and keeps the dialog", async () => {
    const issues = [
      { path: ["name"], message: "Another service has this name; choose a new name." },
    ];
    const fake = fakeServices({
      $post: mock(async () => reply(400, { error: "invalid_request", issues })),
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.type(form.getByLabelText("Slug"), "web-design-2");
    await user.type(form.getByLabelText("Name"), "Web design");
    await user.click(form.getByRole("button", { name: "Add service" }));

    expect(await form.findByText(issues[0]?.message as string)).toBeTruthy();
    expect(form.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("dialog", { name: "Add service" })).toBeTruthy();
  });

  test("Cancel closes the add dialog without posting", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.click(form.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.services.$post).not.toHaveBeenCalled();
  });

  test("target signals are tags: Enter or a comma adds, trimmed, duplicates ignored", async () => {
    renderWithClient(<ServicesSection />, fakeServices());
    const user = userEvent.setup();
    const form = await openAddDialog(user);
    const input = form.getByLabelText("Target signals");

    await user.type(input, "  old site {enter}old site{enter}no cta,");

    expect(form.getAllByRole("button", { name: "Remove old site" }).length).toBe(1);
    expect(form.getByRole("button", { name: "Remove no cta" })).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe("");
  });

  test("Backspace on an empty tag input removes the last tag, and x removes its own", async () => {
    renderWithClient(<ServicesSection />, fakeServices());
    const user = userEvent.setup();
    const form = await openAddDialog(user);
    const input = form.getByLabelText("Disqualifiers");

    await user.type(input, "a{enter}b{enter}c{enter}{backspace}");
    expect(form.queryByRole("button", { name: "Remove c" })).toBeNull();
    await user.click(form.getByRole("button", { name: "Remove a" }));

    expect(form.queryByRole("button", { name: "Remove a" })).toBeNull();
    expect(form.getByRole("button", { name: "Remove b" })).toBeTruthy();
  });

  test("adding and removing a tag is announced", async () => {
    renderWithClient(<ServicesSection />, fakeServices());
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.type(form.getByLabelText("Target signals"), "old site{enter}");
    expect(await form.findByText("Added old site")).toBeTruthy();
    await user.click(form.getByRole("button", { name: "Remove old site" }));

    expect(await form.findByText("Removed old site")).toBeTruthy();
  });

  test("Enter in a tag input adds a tag and does not submit the form", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);
    await user.type(form.getByLabelText("Slug"), "web-design");
    await user.type(form.getByLabelText("Name"), "Web design");

    await user.type(form.getByLabelText("Target signals"), "old site{enter}");

    expect(fake.services.$post).not.toHaveBeenCalled();
  });

  test("more than 50 tags shows the error under the field", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);
    await user.type(form.getByLabelText("Slug"), "web-design");
    await user.type(form.getByLabelText("Name"), "Web design");
    const input = form.getByLabelText("Target signals");
    for (let i = 0; i < 51; i++) await user.type(input, `s${i}{enter}`);

    await user.click(form.getByRole("button", { name: "Add service" }));

    await waitFor(() => expect(input.getAttribute("aria-invalid")).toBe("true"));
    expect(fake.services.$post).not.toHaveBeenCalled();
  });

  test("a row's tags show in the details view and stay editable as tags", async () => {
    const fake = fakeServices({
      $get: mock(async () => reply(200, [service({ targetSignals: ["old site", "no cta"] })])),
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await expand(user, "Web design");
    expect(panel.getByText("old site")).toBeTruthy();
    expect(panel.queryByRole("button", { name: "Remove old site" })).toBeNull();
    await user.click(panel.getByRole("button", { name: "Edit Web design" }));
    await user.click(panel.getByRole("button", { name: "Remove old site" }));
    await user.type(panel.getByLabelText("Target signals"), "slow{enter}");
    await user.click(panel.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
    const [call] = fake.services[":slug"].$patch.mock.calls[0] as unknown as [
      { json: { targetSignals: string[] } },
    ];
    expect(call.json.targetSignals).toEqual(["no cta", "slow"]);
  });

  test("a service row shows its last change", async () => {
    const changed = service({
      updatedBy: { id: "b1ff", name: "Biff Loman" },
      updatedVia: "claude-desktop",
    });
    renderWithClient(
      <ServicesSection />,
      fakeServices({ $get: mock(async () => reply(200, [changed])) }),
    );

    const row = await rowOf("Web design");
    expect(row.getByText(/^Last changed .+ by Biff Loman via claude-desktop$/)).toBeTruthy();
  });

  test("the details form sends the updatedAt it loaded as basedOn", async () => {
    const loaded = activated();
    const moved = { ...loaded, active: false, updatedAt: "2026-12-02T08:00:00.000Z" };
    let current = loaded;
    const fake = fakeServices({
      $get: mock(async () => reply(200, [current])),
      ":slug": {
        $patch: mock(async () => reply(200, current)),
        $delete: mock(async () => reply(204)),
        state: {
          $post: mock(async () => {
            current = moved;
            return reply(200, current);
          }),
        },
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.click(screen.getByRole("switch", { name: "Active Web design" }));
    await waitFor(() => expect(fake.services[":slug"].state.$post).toHaveBeenCalledTimes(1));
    await user.type(panel.getByLabelText("Price notes"), "From 2k");
    await user.click(panel.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
    const [call] = fake.services[":slug"].$patch.mock.calls[0] as unknown as [
      { json: { basedOn: string } },
    ];
    expect(call.json.basedOn).toBe(loaded.updatedAt);
  });

  test("a rename to a taken name shows under the Name field and keeps the edit open", async () => {
    const message = "Another service has this name; choose a new name.";
    const fake = fakeServices({
      $get: mock(async () => reply(200, [service()])),
      ":slug": {
        $patch: mock(async () =>
          reply(400, { error: "invalid_request", issues: [{ path: ["name"], message }] }),
        ),
        $delete: mock(async () => reply(204)),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.type(panel.getByLabelText("Name"), " two");
    await user.click(panel.getByRole("button", { name: "Save" }));

    expect(await panel.findByText(message)).toBeTruthy();
    expect(panel.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true");
  });

  test("a changed_since reply names who changed the service and Reload keeps the typed pitch", async () => {
    const fresh = service({
      name: "Web studio",
      updatedAt: "2026-12-02T08:00:00.000Z",
      updatedBy: { id: "b1ff", name: "Biff Loman" },
      updatedVia: "claude-desktop",
    });
    let current = service();
    const fake = fakeServices({
      $get: mock(async () => reply(200, [current])),
      ":slug": {
        $patch: mock(async () => {
          current = fresh;
          return reply(409, {
            error: "changed_since",
            by: { id: "b1ff", name: "Biff Loman" },
            at: fresh.updatedAt,
            via: "claude-desktop",
          });
        }),
        $delete: mock(async () => reply(204)),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.type(panel.getByLabelText("Pitch"), "Typed pitch");
    await user.click(panel.getByRole("button", { name: "Save" }));

    expect(await panel.findByText(/^Changed by Biff Loman at .+ via claude-desktop$/)).toBeTruthy();
    await user.click(panel.getByRole("button", { name: "Reload" }));

    await waitFor(() =>
      expect((panel.getByLabelText("Name") as HTMLInputElement).value).toBe("Web studio"),
    );
    expect((panel.getByLabelText("Pitch") as HTMLTextAreaElement).value).toBe("Typed pitch");
    expect(panel.queryByText(/^Changed by/)).toBeNull();
    expect(document.activeElement).toBe(panel.getByLabelText("Name"));
    await user.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(2));
    const [, [second]] = fake.services[":slug"].$patch.mock.calls as unknown as [
      unknown,
      [{ json: { basedOn: string; name: string; pitch: string } }],
    ];
    expect(second.json).toMatchObject({
      basedOn: fresh.updatedAt,
      name: "Web studio",
      pitch: "Typed pitch",
    });
  });

  test("a row shows the slug and priority", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);

    const row = await rowOf("Web design");
    expect(row.getByText("web-design")).toBeTruthy();
    expect(row.getByText("priority 0.5")).toBeTruthy();
  });

  test("the row switch posts the state route", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [activated()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Web design")).getByRole("switch", { name: "Active Web design" }),
    );

    await waitFor(() => expect(fake.services[":slug"].state.$post).toHaveBeenCalledTimes(1));
    expect(fake.services[":slug"].state.$post).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: { to: "inactive" },
    });
  });

  test("import shows the API's issues on 400", async () => {
    const fake = fakeServices({
      import: {
        $post: mock(async () =>
          reply(400, {
            error: "invalid_request",
            issues: [{ path: ["services", 0, "slug"], message: "Invalid slug" }],
          }),
        ),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const file = new File(['{"kind":"willy.services"}'], "bundle.json", {
      type: "application/json",
    });

    await user.upload(await screen.findByLabelText("Import bundle"), file);

    expect(await screen.findByText(/services\.0\.slug: Invalid slug/)).toBeTruthy();
  });

  test("import shows created and updated counts and refreshes the list", async () => {
    const fake = fakeServices({
      import: { $post: mock(async () => reply(200, { created: 2, updated: 1 })) },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const file = new File(["{}"], "bundle.json", { type: "application/json" });

    await user.upload(await screen.findByLabelText("Import bundle"), file);

    expect(await screen.findByText("Imported: 2 created, 1 updated")).toBeTruthy();
    await waitFor(() => expect(fake.services.$get).toHaveBeenCalledTimes(2));
  });

  test("a file that is not JSON is not sent", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const file = new File(["nope"], "bundle.json", { type: "application/json" });

    await user.upload(await screen.findByLabelText("Import bundle"), file);

    expect(await screen.findByText("The file is not valid JSON.")).toBeTruthy();
    expect(fake.services.import.$post).not.toHaveBeenCalled();
  });

  test("the Import button opens the file picker", async () => {
    renderWithClient(<ServicesSection />, fakeServices());
    const user = userEvent.setup();
    const input = (await screen.findByLabelText("Import bundle")) as HTMLInputElement;
    const click = mock(() => {});
    input.click = click;

    await user.click(screen.getByRole("button", { name: "Import" }));

    expect(click).toHaveBeenCalledTimes(1);
  });

  test("export downloads the bundle as a file", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const create = mock(() => "blob:bundle");
    const revoke = mock(() => {});
    const click = mock(() => {});
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
    HTMLAnchorElement.prototype.click = click;

    await user.click(await screen.findByRole("button", { name: "Export" }));

    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(fake.services.export.$get).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:bundle");
  });

  test("Delete asks first and deletes on confirm", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.click(panel.getByRole("button", { name: "Delete service Web design" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete Web design?" }));
    expect(dialog.getByText("Its rules and fits go with it.")).toBeTruthy();
    expect(fake.services[":slug"].$delete).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Delete service" }));

    await waitFor(() =>
      expect(fake.services[":slug"].$delete).toHaveBeenCalledWith({
        param: { slug: "web-design" },
      }),
    );
  });

  test("Delete service is offered only while editing", async () => {
    renderWithClient(
      <ServicesSection />,
      fakeServices({ $get: mock(async () => reply(200, [service()])) }),
    );
    const user = userEvent.setup();

    const panel = await expand(user, "Web design");
    expect(panel.queryByRole("button", { name: /Delete service/ })).toBeNull();
    await user.click(panel.getByRole("button", { name: "Edit Web design" }));

    expect(panel.getByRole("button", { name: "Delete service Web design" })).toBeTruthy();
  });

  test("Cancel keeps the service", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.click(panel.getByRole("button", { name: "Delete service Web design" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Web design?" })).getByRole(
        "button",
        { name: "Cancel" },
      ),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.services[":slug"].$delete).not.toHaveBeenCalled();
  });

  test("after a delete, focus moves to the next row's toggle, else the previous, else the list", async () => {
    let rows = [
      service({ slug: "alpha", name: "Alpha" }),
      service({ slug: "beta", name: "Beta" }),
      service({ slug: "gamma", name: "Gamma" }),
    ];
    const fake = fakeServices({
      $get: mock(async () => reply(200, rows)),
      ":slug": {
        $patch: mock(async () => reply(200, {})),
        $delete: mock(async (...args: unknown[]) => {
          const { param } = args[0] as { param: { slug: string } };
          rows = rows.filter((r) => r.slug !== param.slug);
          return reply(204);
        }),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const remove = async (name: string) => {
      const panel = await startEdit(user, name);
      await user.click(panel.getByRole("button", { name: `Delete service ${name}` }));
      await user.click(
        within(await screen.findByRole("dialog", { name: `Delete ${name}?` })).getByRole("button", {
          name: "Delete service",
        }),
      );
    };

    await remove("Beta");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Gamma" })),
    );
    await remove("Gamma");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Alpha" })),
    );
    await remove("Alpha");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("list", { name: "Services" })),
    );
  });

  test("a failed delete shows an error and keeps the row", async () => {
    const fake = fakeServices({
      $get: mock(async () => reply(200, [service()])),
      ":slug": {
        $patch: mock(async () => reply(200, {})),
        $delete: mock(async () => reply(500, {})),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.click(panel.getByRole("button", { name: "Delete service Web design" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Web design?" })).getByRole(
        "button",
        { name: "Delete service" },
      ),
    );

    expect(await screen.findByText("Could not delete Web design.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Web design" })).toBeTruthy();
  });

  test("a row expands into read-only details, and Edit makes them editable", async () => {
    const fake = fakeServices({
      $get: mock(async () => reply(200, [service({ pitch: "Sites that sell." })])),
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const toggle = await screen.findByRole("button", { name: "Web design" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    const panel = await expand(user, "Web design");

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.getByText("Sites that sell.")).toBeTruthy();
    expect(panel.queryByLabelText("Pitch")).toBeNull();
    await user.click(panel.getByRole("button", { name: "Edit Web design" }));
    expect((panel.getByLabelText("Pitch") as HTMLTextAreaElement).value).toBe("Sites that sell.");
    expect(document.activeElement).toBe(panel.getByLabelText("Name"));
  });

  test("the tabs are a tablist with the selected tab marked, switched by arrow keys", async () => {
    renderWithClient(
      <ServicesSection />,
      fakeServices({ $get: mock(async () => reply(200, [service()])) }),
    );
    const user = userEvent.setup();
    await expand(user, "Web design");

    const list = screen.getByRole("tablist", { name: "Web design" });
    const details = within(list).getByRole("tab", { name: "Details" });
    const rules = within(list).getByRole("tab", { name: "Rules · 0" });
    expect(details.getAttribute("aria-selected")).toBe("true");
    expect(rules.getAttribute("aria-selected")).toBe("false");
    expect(details.getAttribute("aria-controls")).toBe(
      screen.getByRole("tabpanel", { name: "Details" }).id,
    );

    await act(async () => details.focus());
    await user.keyboard("{ArrowRight}");

    expect(rules.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "Rules · 0" })).toBeTruthy();
  });

  test("only one service is expanded at a time", async () => {
    renderWithClient(
      <ServicesSection />,
      fakeServices({
        $get: mock(async () =>
          reply(200, [service(), service({ slug: "seo", name: "SEO audit" })]),
        ),
      }),
    );
    const user = userEvent.setup();

    await expand(user, "Web design");
    await user.click(await screen.findByRole("button", { name: "SEO audit" }));

    expect(screen.getByRole("button", { name: "Web design" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(screen.getAllByRole("tabpanel").length).toBe(1);
  });

  test("Cancel returns the details to read-only without saving", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.type(panel.getByLabelText("Name"), " studio");
    await user.click(panel.getByRole("button", { name: "Cancel" }));

    expect(panel.queryByLabelText("Name")).toBeNull();
    expect(document.activeElement).toBe(panel.getByRole("button", { name: "Edit Web design" }));
    expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();
  });

  test("editing a service sends its detail fields and not its rules or threshold", async () => {
    const svc = service({
      llmThreshold: 40,
      rules: [
        {
          id: "small-team",
          kind: "fact",
          label: "Small team",
          expr: "company.teamSize <= 50",
          effect: { points: 10 },
        },
      ],
    });
    const fake = fakeServices({ $get: mock(async () => reply(200, [svc])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    expect(panel.getByLabelText("Slug").hasAttribute("readonly")).toBe(true);
    await user.type(panel.getByLabelText("Name"), " studio");
    await user.click(panel.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
    expect(fake.services[":slug"].$patch).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: {
        name: "Web design studio",
        pitch: svc.pitch,
        priceNotes: svc.priceNotes,
        targetSignals: svc.targetSignals,
        disqualifiers: svc.disqualifiers,
        priorityWeight: svc.priorityWeight,
        basedOn: svc.updatedAt,
      },
    });
    await waitFor(() => expect(panel.queryByLabelText("Name")?.textContent).toBeUndefined());
    expect(await panel.findByText("Saved")).toBeTruthy();
  });

  test("an invalid detail shows under its field and keeps editing", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.clear(panel.getByLabelText("Name"));
    await user.click(panel.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(panel.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true"),
    );
    expect(document.activeElement).toBe(panel.getByLabelText("Name"));
    expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();
  });

  test("the Rules tab shows the rules read-only", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await openRules(user, "Web design");

    expect(panel.getByRole("form", { name: "Rules for Web design" })).toBeTruthy();
    expect(panel.queryByLabelText("LLM threshold")).toBeNull();
    expect(panel.getByText("25")).toBeTruthy();
  });

  test("a rule's error from the API shows under its field", async () => {
    const svc = service({
      rules: [
        {
          id: "small-team",
          kind: "fact",
          label: "Small team",
          expr: "company.teamSize <= 50",
          effect: { points: 10 },
        },
      ],
    });
    const fake = fakeServices({
      $get: mock(async () => reply(200, [svc])),
      ":slug": {
        $patch: mock(async () =>
          reply(400, {
            error: "invalid_rule",
            issues: [{ path: ["rules", 0, "expr"], message: "Server rejects this expression" }],
          }),
        ),
        $delete: mock(async () => reply(204)),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await openRules(user, "Web design", 1);
    await user.click(panel.getByRole("button", { name: "Edit rules of Web design" }));
    await user.click(panel.getByRole("button", { name: "Save" }));

    expect(await panel.findByText("Server rejects this expression")).toBeTruthy();
    expect(panel.getByLabelText("Expression").getAttribute("aria-invalid")).toBe("true");
  });

  test("saving the details after saving rules leaves the saved rules alone", async () => {
    let current = service();
    const fake = fakeServices({
      $get: mock(async () => reply(200, [current])),
      ":slug": {
        $patch: mock(async ({ json }: { json: Partial<typeof current> }) => {
          current = { ...current, ...json };
          return reply(200, current);
        }),
        $delete: mock(async () => reply(204)),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const rules = await openRules(user, "Web design");
    await user.click(rules.getByRole("button", { name: "Edit rules of Web design" }));
    await user.click(rules.getByRole("button", { name: "Insert example fact rule" }));
    await user.click(rules.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
    await rules.findByText("Saved");

    await user.click(screen.getByRole("tab", { name: "Details" }));
    const details = within(await screen.findByRole("tabpanel"));
    await user.click(details.getByRole("button", { name: "Edit Web design" }));
    await user.type(details.getByLabelText("Name"), " studio");
    await user.click(details.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(2));
    const second = fake.services[":slug"].$patch.mock.calls[1] as unknown as [
      { json: { rules?: unknown[]; name: string } },
    ];
    expect(second[0].json.rules).toBeUndefined();
    expect(second[0].json.name).toBe("Web design studio");
    expect(current.rules.length).toBe(1);
  });

  test("unsaved edits survive switching tabs and collapsing the row, and the row says so", async () => {
    renderWithClient(
      <ServicesSection />,
      fakeServices({
        $get: mock(async () =>
          reply(200, [service(), service({ slug: "seo", name: "SEO audit" })]),
        ),
      }),
    );
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.type(panel.getByLabelText("Name"), " studio");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Rules · 0" }));
    await user.click(screen.getByRole("tab", { name: "Details" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Web design studio");

    await user.click(await screen.findByRole("button", { name: "SEO audit" }));
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Web design" }));

    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Web design studio");
  });

  test("a failed active toggle shows an error", async () => {
    const fake = fakeServices({
      $get: mock(async () => reply(200, [activated()])),
      ":slug": {
        $patch: mock(async () => reply(200, {})),
        $delete: mock(async () => reply(204)),
        state: { $post: mock(async () => reply(500, {})) },
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Web design")).getByRole("switch", { name: "Active Web design" }),
    );

    expect(await screen.findByText("Could not update Web design.")).toBeTruthy();
  });

  test("the import file input is out of the accessibility tree", async () => {
    renderWithClient(<ServicesSection />, fakeServices());

    const input = (await screen.findByLabelText("Import bundle")) as HTMLInputElement;
    expect(input.hidden).toBe(true);
  });

  test("delete focus ignores the lists inside the deleted row's own panel", async () => {
    let rows = [
      service({ slug: "alpha", name: "Alpha" }),
      service({ slug: "beta", name: "Beta" }),
      service({ slug: "gamma", name: "Gamma" }),
    ];
    const fake = fakeServices({
      $get: mock(async () => reply(200, rows)),
      ":slug": {
        $patch: mock(async () => reply(200, {})),
        $delete: mock(async () => {
          rows = rows.filter((r) => r.slug !== "beta");
          return reply(204);
        }),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await openRules(user, "Beta");
    await user.click(panel.getByRole("button", { name: "How rules work" }));
    expect(panel.getAllByRole("list").length).toBeGreaterThan(0);
    await user.click(panel.getByRole("button", { name: "Edit rules of Beta" }));
    await user.click(panel.getByRole("button", { name: "Delete service Beta" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Beta?" })).getByRole("button", {
        name: "Delete service",
      }),
    );

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Gamma" })),
    );
  });

  test("toggling Active while editing neither flags unsaved changes nor shows a stale value", async () => {
    let current = activated();
    const fake = fakeServices({
      $get: mock(async () => reply(200, [current])),
      ":slug": {
        $patch: mock(async () => reply(200, current)),
        $delete: mock(async () => reply(204)),
        state: {
          $post: mock(async ({ json }: { json: { to: string } }) => {
            current = { ...current, active: json.to === "active" };
            return reply(200, current);
          }),
        },
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    expect(panel.getByText(/^Yes/)).toBeTruthy();
    await user.click(screen.getByRole("switch", { name: "Active Web design" }));

    expect(await panel.findByText("No")).toBeTruthy();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  test("a service with stored tags that break the tag rules can still be toggled and have its rules saved", async () => {
    const svc = activated({ targetSignals: ["x".repeat(300), "dup", "dup"] });
    const fake = fakeServices({ $get: mock(async () => reply(200, [svc])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Web design")).getByRole("switch", { name: "Active Web design" }),
    );
    await waitFor(() =>
      expect(fake.services[":slug"].state.$post).toHaveBeenCalledWith({
        param: { slug: "web-design" },
        json: { to: "inactive" },
      }),
    );
    const panel = await openRules(user, "Web design");
    await user.click(panel.getByRole("button", { name: "Edit rules of Web design" }));
    await user.click(panel.getByRole("button", { name: "Insert example fact rule" }));
    await user.click(panel.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
    const [second] = fake.services[":slug"].$patch.mock.calls as unknown as [
      [{ json: { rules: unknown[]; llmThreshold: number } }],
    ];
    expect(second[0].json.rules.length).toBe(1);
    expect(second[0].json.llmThreshold).toBe(25);
  });

  test("stored duplicate tags render without key warnings and one remove button removes one copy", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const fake = fakeServices({
        $get: mock(async () => reply(200, [service({ targetSignals: ["dup", "dup", "other"] })])),
      });
      renderWithClient(<ServicesSection />, fake);
      const user = userEvent.setup();

      const panel = await startEdit(user, "Web design");
      await user.click(panel.getAllByRole("button", { name: "Remove dup" })[0] as HTMLElement);

      expect(panel.getAllByRole("button", { name: "Remove dup" })).toHaveLength(1);
      expect(panel.getByRole("button", { name: "Remove other" })).toBeTruthy();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  test("a tag cannot be longer than 200 characters", async () => {
    renderWithClient(<ServicesSection />, fakeServices());
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    expect((form.getByLabelText("Target signals") as HTMLInputElement).maxLength).toBe(200);
  });

  test("Save returns focus to the Edit button", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const panel = await startEdit(user, "Web design");
    await user.click(panel.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(document.activeElement).toBe(panel.getByRole("button", { name: "Edit Web design" })),
    );
  });

  test("an import error is announced again when the same file fails twice", async () => {
    const fake = fakeServices({ import: { $post: mock(async () => reply(500, {})) } });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const file = new File(["{}"], "bundle.json", { type: "application/json" });
    const input = await screen.findByLabelText("Import bundle");

    await user.upload(input, file);
    const first = await screen.findByText("Import failed.");
    await user.upload(input, file);

    await waitFor(() => expect(screen.getByText("Import failed.")).not.toBe(first));
  });

  describe("lifecycle", () => {
    const withServices = (rows: unknown[]) =>
      fakeServices({ $get: mock(async () => reply(200, rows)) });

    test("a new unactivated service is listed and an inactive activated service is hidden until Show inactive is on", async () => {
      try {
        localStorage.removeItem("willy.services.showInactive");
      } catch {}
      renderWithClient(
        <ServicesSection />,
        withServices([
          service({ slug: "draft", name: "Fresh idea" }),
          activated({ slug: "live", name: "Live one" }),
          activated({ slug: "paused", name: "Paused one", active: false }),
        ]),
      );
      const user = userEvent.setup();

      expect(await screen.findByText("Fresh idea")).toBeTruthy();
      expect(screen.getByText("Live one")).toBeTruthy();
      expect(screen.queryByText("Paused one")).toBeNull();
      expect((await rowOf("Fresh idea")).getByText("Unactivated service")).toBeTruthy();
      expect((await rowOf("Live one")).queryByText("Unactivated service")).toBeNull();

      await user.click(screen.getByRole("switch", { name: "Show inactive" }));

      expect(await screen.findByText("Paused one")).toBeTruthy();
    });

    test("the create form has no active switch", async () => {
      renderWithClient(<ServicesSection />, fakeServices());
      const form = await openAddDialog(userEvent.setup());

      expect(form.queryByRole("switch")).toBeNull();
      expect(form.queryByText("Active")).toBeNull();
    });

    test("activating an unactivated service asks first and cancelling sends nothing", async () => {
      const fake = withServices([service()]);
      renderWithClient(<ServicesSection />, fake);
      const user = userEvent.setup();

      await user.click(
        (await rowOf("Web design")).getByRole("switch", { name: "Active Web design" }),
      );
      const dialog = within(await screen.findByRole("dialog", { name: "Activate this service?" }));
      expect(
        dialog.getByText(
          "Its name, pitch, target signals and disqualifiers can no longer be changed, and it can no longer be deleted. Leads that pass its rules get a fit.",
        ),
      ).toBeTruthy();
      await user.click(dialog.getByRole("button", { name: "Cancel" }));
      expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();

      await user.click(
        (await rowOf("Web design")).getByRole("switch", { name: "Active Web design" }),
      );
      await user.click(
        within(await screen.findByRole("dialog", { name: "Activate this service?" })).getByRole(
          "button",
          { name: "Activate" },
        ),
      );

      await waitFor(() =>
        expect(fake.services[":slug"].state.$post).toHaveBeenCalledWith({
          param: { slug: "web-design" },
          json: { to: "active" },
        }),
      );
    });

    test("an activated service shows its frozen fields read-only and saves price notes without sending them", async () => {
      const fake = withServices([
        activated({ pitch: "We build sites", targetSignals: ["old site"] }),
      ]);
      renderWithClient(<ServicesSection />, fake);
      const user = userEvent.setup();

      const panel = await startEdit(user, "Web design");
      expect(panel.queryByLabelText("Name")).toBeNull();
      expect(panel.queryByLabelText("Pitch")).toBeNull();
      expect(panel.queryByLabelText("Target signals")).toBeNull();
      expect(panel.queryByLabelText("Disqualifiers")).toBeNull();
      expect(panel.getByText("We build sites")).toBeTruthy();
      await user.type(panel.getByLabelText("Price notes"), "From 2k");
      await user.click(panel.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
      expect(fake.services[":slug"].$patch).toHaveBeenCalledWith({
        param: { slug: "web-design" },
        json: { priceNotes: "From 2k", priorityWeight: 0.5, basedOn: "2026-12-01T09:30:00.000Z" },
      });
    });

    test("a frozen refusal names the fields", async () => {
      const fake = fakeServices({
        $get: mock(async () => reply(200, [activated()])),
        ":slug": {
          $patch: mock(async () =>
            reply(409, { error: "service_frozen", fields: ["name", "pitch"] }),
          ),
          $delete: mock(async () => reply(204)),
        },
      });
      renderWithClient(<ServicesSection />, fake);
      const user = userEvent.setup();

      const panel = await startEdit(user, "Web design");
      await user.type(panel.getByLabelText("Price notes"), "x");
      await user.click(panel.getByRole("button", { name: "Save" }));

      expect(await panel.findByText("These fields are frozen: name, pitch")).toBeTruthy();
    });

    test("Duplicate opens a prefilled create form with an empty slug", async () => {
      const fake = withServices([
        activated({ pitch: "We build sites", priceNotes: "From 2k", targetSignals: ["old site"] }),
      ]);
      renderWithClient(<ServicesSection />, fake);
      const user = userEvent.setup();

      const panel = await expand(user, "Web design");
      await user.click(panel.getByRole("button", { name: "Duplicate Web design" }));

      const form = within(await screen.findByRole("dialog", { name: "Add service" }));
      expect((form.getByLabelText("Slug") as HTMLInputElement).value).toBe("");
      expect((form.getByLabelText("Name") as HTMLInputElement).value).toBe("Web design");
      expect((form.getByLabelText("Pitch") as HTMLTextAreaElement).value).toBe("We build sites");
      expect((form.getByLabelText("Price notes") as HTMLTextAreaElement).value).toBe("From 2k");
      expect(form.getByText("old site")).toBeTruthy();
    });

    test("a duplicate is created unactivated with the typed slug and the copied rules and threshold", async () => {
      const rule = {
        id: "small-team",
        kind: "fact",
        label: "Small team",
        expr: "company.teamSize <= 50",
        effect: { points: 10 },
      };
      const fake = withServices([
        activated({ pitch: "We build sites", rules: [rule], llmThreshold: 40 }),
      ]);
      renderWithClient(<ServicesSection />, fake);
      const user = userEvent.setup();

      const panel = await expand(user, "Web design");
      await user.click(panel.getByRole("button", { name: "Duplicate Web design" }));
      const form = within(await screen.findByRole("dialog", { name: "Add service" }));
      await user.type(form.getByLabelText("Slug"), "web-design-2");
      await user.click(form.getByRole("button", { name: "Add service" }));

      await waitFor(() => expect(fake.services.$post).toHaveBeenCalledTimes(1));
      expect(fake.services.$post).toHaveBeenCalledWith({
        json: {
          slug: "web-design-2",
          name: "Web design",
          pitch: "We build sites",
          priceNotes: "",
          targetSignals: [],
          disqualifiers: [],
          priorityWeight: 0.5,
          rules: [rule],
          llmThreshold: 40,
        },
      });
    });

    test("a 409 without a JSON body shows the generic save error", async () => {
      const fake = fakeServices({
        $get: mock(async () => reply(200, [activated()])),
        ":slug": {
          $patch: mock(async () => ({
            ok: false,
            status: 409,
            json: async () => {
              throw new SyntaxError("not json");
            },
          })),
          $delete: mock(async () => reply(204)),
        },
      });
      renderWithClient(<ServicesSection />, fake);
      const user = userEvent.setup();

      const panel = await startEdit(user, "Web design");
      await user.type(panel.getByLabelText("Price notes"), "x");
      await user.click(panel.getByRole("button", { name: "Save" }));

      expect(await panel.findByText("Could not save the service.")).toBeTruthy();
    });

    test("an import refused for frozen fields names the services and fields", async () => {
      const fake = fakeServices({
        import: {
          $post: mock(async () =>
            reply(409, {
              error: "service_frozen",
              services: [{ slug: "web-design", fields: ["name", "pitch"] }],
            }),
          ),
        },
      });
      renderWithClient(<ServicesSection />, fake);
      const file = new File(['{"kind":"willy.services"}'], "bundle.json", {
        type: "application/json",
      });

      await userEvent.setup().upload(await screen.findByLabelText("Import bundle"), file);

      expect(
        await screen.findByText("These fields are frozen: web-design (name, pitch)"),
      ).toBeTruthy();
    });

    test("Show inactive persists across a remount and works when storage throws", async () => {
      const rows = [activated({ slug: "paused", name: "Paused one", active: false })];
      try {
        localStorage.removeItem("willy.services.showInactive");
      } catch {}
      const first = renderWithClient(<ServicesSection />, withServices(rows));
      await userEvent.setup().click(await screen.findByRole("switch", { name: "Show inactive" }));
      expect(await screen.findByText("Paused one")).toBeTruthy();
      first.unmount();

      renderWithClient(<ServicesSection />, withServices(rows));
      expect(await screen.findByText("Paused one")).toBeTruthy();
      cleanup();

      const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          throw new Error("blocked");
        },
      });
      try {
        renderWithClient(<ServicesSection />, withServices(rows));
        const user = userEvent.setup();
        await user.click(await screen.findByRole("switch", { name: "Show inactive" }));
        expect(await screen.findByText("Paused one")).toBeTruthy();
      } finally {
        if (original) Object.defineProperty(globalThis, "localStorage", original);
      }
    });

    test("an activated service offers Deactivate in both tabs and no Delete", async () => {
      const fake = withServices([activated()]);
      renderWithClient(<ServicesSection />, fake);
      const user = userEvent.setup();

      const details = await startEdit(user, "Web design");
      expect(details.queryByRole("button", { name: /Delete service/ })).toBeNull();
      await user.click(details.getByRole("button", { name: "Deactivate Web design" }));
      await waitFor(() =>
        expect(fake.services[":slug"].state.$post).toHaveBeenCalledWith({
          param: { slug: "web-design" },
          json: { to: "inactive" },
        }),
      );

      await user.click(screen.getByRole("tab", { name: "Rules · 0" }));
      const rules = within(await screen.findByRole("tabpanel"));
      await user.click(rules.getByRole("button", { name: "Edit rules of Web design" }));
      expect(rules.getByRole("button", { name: "Deactivate Web design" })).toBeTruthy();
      expect(rules.queryByRole("button", { name: /Delete service/ })).toBeNull();
    });

    test("an unactivated service offers Delete in both tabs", async () => {
      renderWithClient(<ServicesSection />, withServices([service()]));
      const user = userEvent.setup();

      const details = await startEdit(user, "Web design");
      expect(details.getByRole("button", { name: "Delete service Web design" })).toBeTruthy();
      expect(details.queryByRole("button", { name: /Deactivate|Activate/ })).toBeNull();

      await user.click(screen.getByRole("tab", { name: "Rules · 0" }));
      const rules = within(await screen.findByRole("tabpanel"));
      await user.click(rules.getByRole("button", { name: "Edit rules of Web design" }));
      expect(rules.getByRole("button", { name: "Delete service Web design" })).toBeTruthy();
    });
  });
});
