import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ServicesSection } from "../src/settings/services/services-section";
import { renderWithClient, reply } from "./helpers";

const service = (overrides: Record<string, unknown> = {}) => ({
  slug: "web-design",
  name: "Web design",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: true,
  rules: [],
  llmThreshold: 25,
  ...overrides,
});

function fakeServices(overrides: Record<string, unknown> = {}) {
  return {
    companies: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
    services: {
      $get: mock(async () => reply(200, [])),
      $post: mock(async () => reply(201, {})),
      export: { $get: mock(async () => reply(200, {})) },
      import: { $post: mock(async () => reply(200, { created: 0, updated: 0 })) },
      ":slug": {
        $put: mock(async () => reply(200, {})),
        $delete: mock(async () => reply(204)),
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

  test("a valid form creates the service with list fields split by line and closes", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.type(form.getByLabelText("Slug"), "web-design");
    await user.type(form.getByLabelText("Name"), "Web design");
    await user.type(form.getByLabelText("Target signals"), "old site{enter}no cta");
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
        active: true,
        rules: [],
        llmThreshold: 25,
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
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

  test("Cancel closes the add dialog without posting", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const form = await openAddDialog(user);

    await user.click(form.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fake.services.$post).not.toHaveBeenCalled();
  });

  test("a row shows the slug and priority", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);

    const row = await rowOf("Web design");
    expect(row.getByText("web-design")).toBeTruthy();
    expect(row.getByText("priority 0.5")).toBeTruthy();
  });

  test("the active switch saves the whole service", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Web design")).getByRole("switch", { name: "Active Web design" }),
    );

    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(1));
    expect(fake.services[":slug"].$put).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: service({ active: false }),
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

    await user.click(
      (await rowOf("Web design")).getByRole("button", { name: "Delete Web design" }),
    );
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

  test("Cancel keeps the service", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Web design")).getByRole("button", { name: "Delete Web design" }),
    );
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Web design?" })).getByRole(
        "button",
        {
          name: "Cancel",
        },
      ),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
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
        $put: mock(async () => reply(200, {})),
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
      await user.click((await rowOf(name)).getByRole("button", { name: `Delete ${name}` }));
      await user.click(
        within(await screen.findByRole("dialog", { name: `Delete ${name}?` })).getByRole("button", {
          name: "Delete service",
        }),
      );
    };

    await remove("Beta");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Gamma" })),
    );
    await remove("Gamma");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Alpha" })),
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
        $put: mock(async () => reply(200, {})),
        $delete: mock(async () => reply(500, {})),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click(
      (await rowOf("Web design")).getByRole("button", { name: "Delete Web design" }),
    );
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Web design?" })).getByRole(
        "button",
        {
          name: "Delete service",
        },
      ),
    );

    expect(await screen.findByText("Could not delete Web design.")).toBeTruthy();
    expect(screen.getByText("Web design")).toBeTruthy();
  });

  test("editing a service carries its rules and threshold through unchanged", async () => {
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

    await user.click((await rowOf("Web design")).getByRole("button", { name: "Edit Web design" }));
    const form = within(await screen.findByRole("form", { name: "Edit Web design" }));
    expect(form.getByLabelText("Slug").hasAttribute("readonly")).toBe(true);
    await user.type(form.getByLabelText("Name"), " studio");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(1));
    expect(fake.services[":slug"].$put).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: { ...svc, name: "Web design studio" },
    });
  });

  test("Cancel closes the edit form without saving", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click((await rowOf("Web design")).getByRole("button", { name: "Edit Web design" }));
    await user.click(
      within(await screen.findByRole("form", { name: "Edit Web design" })).getByRole("button", {
        name: "Cancel",
      }),
    );

    await waitFor(() => expect(screen.queryByRole("form", { name: "Edit Web design" })).toBeNull());
    expect(fake.services[":slug"].$put).not.toHaveBeenCalled();
  });

  test("Rules opens the editor inside the row", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    const row = await rowOf("Web design");
    await user.click(row.getByRole("button", { name: "Rules Web design" }));

    expect(await row.findByLabelText("LLM threshold")).toBeTruthy();
    expect(row.getByRole("form", { name: "Rules for Web design" })).toBeTruthy();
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
        $put: mock(async () =>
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

    await user.click((await rowOf("Web design")).getByRole("button", { name: "Rules Web design" }));
    const form = within(await screen.findByRole("form", { name: "Rules for Web design" }));
    await user.click(form.getByRole("button", { name: "Save" }));

    expect(await form.findByText("Server rejects this expression")).toBeTruthy();
    expect(form.getByLabelText("Expression").getAttribute("aria-invalid")).toBe("true");
  });

  test("saving Edit after saving rules in the editor keeps the new rules", async () => {
    let current = service();
    const fake = fakeServices({
      $get: mock(async () => reply(200, [current])),
      ":slug": {
        $put: mock(async ({ json }: { json: typeof current }) => {
          current = json;
          return reply(200, json);
        }),
        $delete: mock(async () => reply(204)),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click((await rowOf("Web design")).getByRole("button", { name: "Rules Web design" }));
    await user.click(await screen.findByRole("button", { name: "Insert example fact rule" }));
    await user.click(
      within(screen.getByRole("form", { name: "Rules for Web design" })).getByRole("button", {
        name: "Save",
      }),
    );
    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(1));
    await screen.findByText("Saved");

    await user.click(screen.getByRole("button", { name: "Edit Web design" }));
    const form = within(await screen.findByRole("form", { name: "Edit Web design" }));
    await user.type(form.getByLabelText("Name"), " studio");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(2));
    const second = fake.services[":slug"].$put.mock.calls[1] as unknown as [
      { json: { rules: unknown[]; name: string } },
    ];
    expect(second[0].json.rules.length).toBe(1);
    expect(second[0].json.name).toBe("Web design studio");
  });
  test("a failed active toggle shows an error", async () => {
    const fake = fakeServices({
      $get: mock(async () => reply(200, [service()])),
      ":slug": { $put: mock(async () => reply(500, {})), $delete: mock(async () => reply(204)) },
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

  test("the Rules button reports whether its editor is open", async () => {
    const fake = fakeServices({ $get: mock(async () => reply(200, [service()])) });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const button = (await rowOf("Web design")).getByRole("button", { name: "Rules Web design" });
    expect(button.getAttribute("aria-expanded")).toBe("false");

    await user.click(button);

    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  test("opening another row's rules never swaps the closing row's content", async () => {
    const fake = fakeServices({
      $get: mock(async () => reply(200, [service(), service({ slug: "seo", name: "SEO audit" })])),
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();
    const real = globalThis.getComputedStyle;
    globalThis.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      const style = real(el, pseudo);
      if (!el.classList.contains("collapse-content")) return style;
      return new Proxy(style, {
        get: (target, key) =>
          key === "animationName"
            ? el.getAttribute("data-state") === "closed"
              ? "collapse-up"
              : "collapse-down"
            : Reflect.get(target, key, target),
      });
    }) as typeof globalThis.getComputedStyle;

    try {
      await user.click(
        (await rowOf("Web design")).getByRole("button", { name: "Edit Web design" }),
      );
      await screen.findByRole("form", { name: "Edit Web design" });
      await user.click((await rowOf("SEO audit")).getByRole("button", { name: "Rules SEO audit" }));
      await screen.findByRole("form", { name: "Rules for SEO audit" });

      expect(screen.queryByRole("form", { name: "Rules for Web design" })).toBeNull();
    } finally {
      globalThis.getComputedStyle = real;
    }
  });

  test("delete focus ignores the lists inside an open editor", async () => {
    let rows = [
      service({ slug: "alpha", name: "Alpha" }),
      service({ slug: "beta", name: "Beta" }),
      service({ slug: "gamma", name: "Gamma" }),
    ];
    const fake = fakeServices({
      $get: mock(async () => reply(200, rows)),
      ":slug": {
        $put: mock(async () => reply(200, {})),
        $delete: mock(async () => {
          rows = rows.filter((r) => r.slug !== "beta");
          return reply(204);
        }),
      },
    });
    renderWithClient(<ServicesSection />, fake);
    const user = userEvent.setup();

    await user.click((await rowOf("Alpha")).getByRole("button", { name: "Rules Alpha" }));
    await user.click(await screen.findByRole("button", { name: "How rules work" }));
    await user.click((await rowOf("Beta")).getByRole("button", { name: "Delete Beta" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Beta?" })).getByRole("button", {
        name: "Delete service",
      }),
    );

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Gamma" })),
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
});
