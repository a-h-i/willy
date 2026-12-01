import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ServicesScreen } from "../src/routes/services";
import { renderWithClient, reply } from "./helpers";

function fakeServices(overrides: Record<string, unknown> = {}) {
  return {
    services: {
      $get: mock(async () => reply(200, [])),
      $post: mock(async () => reply(201, {})),
      export: { $get: mock(async () => reply(200, {})) },
      import: { $post: mock(async () => reply(200, { created: 0, updated: 0 })) },
      ":slug": { $put: mock(async () => reply(200, {})), $delete: mock(async () => reply(204)) },
      ...overrides,
    },
  };
}

describe("services screen", () => {
  test("service form rejects an invalid slug before submitting", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "New service" }));
    await user.type(screen.getByLabelText("Slug"), "Not A Slug");
    await user.type(screen.getByLabelText("Name"), "Web design");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/slug/i, { selector: ".field-error" })).toBeTruthy();
    expect(fake.services.$post).not.toHaveBeenCalled();
  });

  test("a valid form creates the service with list fields split by line", async () => {
    const fake = fakeServices();
    renderWithClient(<ServicesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "New service" }));
    await user.type(screen.getByLabelText("Slug"), "web-design");
    await user.type(screen.getByLabelText("Name"), "Web design");
    await user.type(screen.getByLabelText("Target signals"), "old site{enter}no cta");
    await user.click(screen.getByRole("button", { name: "Save" }));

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
    renderWithClient(<ServicesScreen />, fake);
    const user = userEvent.setup();
    const file = new File(['{"kind":"willy.services"}'], "bundle.json", {
      type: "application/json",
    });

    await user.upload(await screen.findByLabelText("Import bundle"), file);

    expect(await screen.findByText(/services\.0\.slug: Invalid slug/)).toBeTruthy();
  });

  test("import shows created and updated counts", async () => {
    const fake = fakeServices({
      import: { $post: mock(async () => reply(200, { created: 2, updated: 1 })) },
    });
    renderWithClient(<ServicesScreen />, fake);
    const user = userEvent.setup();
    const file = new File(["{}"], "bundle.json", { type: "application/json" });

    await user.upload(await screen.findByLabelText("Import bundle"), file);

    expect(await screen.findByText("Imported: 2 created, 1 updated")).toBeTruthy();
  });

  test("delete asks for in-page confirmation first", async () => {
    const svc = {
      slug: "web-design",
      name: "Web design",
      pitch: "",
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      priorityWeight: 0.5,
      active: true,
    };
    const fake = fakeServices({ $get: mock(async () => reply(200, [svc])) });
    renderWithClient(<ServicesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Delete web-design" }));
    expect(fake.services[":slug"].$delete).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));

    await waitFor(() =>
      expect(fake.services[":slug"].$delete).toHaveBeenCalledWith({
        param: { slug: "web-design" },
      }),
    );
  });

  test("editing a service carries its rules and threshold through unchanged", async () => {
    const rules = [
      {
        id: "small-team",
        kind: "fact",
        label: "Small team",
        expr: "company.teamSize <= 50",
        effect: { points: 10 },
      },
    ];
    const svc = {
      slug: "web-design",
      name: "Web design",
      pitch: "",
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      priorityWeight: 0.5,
      active: true,
      rules,
      llmThreshold: 40,
    };
    const fake = fakeServices({ $get: mock(async () => reply(200, [svc])) });
    renderWithClient(<ServicesScreen />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit web-design" }));
    await user.type(screen.getByLabelText("Name"), " studio");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(1));
    expect(fake.services[":slug"].$put).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: { ...svc, name: "Web design studio" },
    });
  });

  test("the rules button opens the rules editor for that service", async () => {
    const svc = {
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
    };
    const fake = fakeServices({ $get: mock(async () => reply(200, [svc])) });
    renderWithClient(<ServicesScreen />, {
      ...fake,
      companies: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Rules web-design" }));

    expect(await screen.findByLabelText("LLM threshold")).toBeTruthy();
  });

  test("saving Edit after saving rules in the editor keeps the new rules", async () => {
    let current = {
      slug: "web-design",
      name: "Web design",
      pitch: "",
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      priorityWeight: 0.5,
      active: true,
      rules: [] as unknown[],
      llmThreshold: 25,
    };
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
    renderWithClient(<ServicesScreen />, {
      ...fake,
      companies: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit web-design" }));
    await user.click(screen.getByRole("button", { name: "Rules web-design" }));
    await user.click(await screen.findByRole("button", { name: "Insert example fact rule" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(1));
    await screen.findByText("Saved");

    await user.click(screen.getByRole("button", { name: "Edit web-design" }));
    await user.type(screen.getByLabelText("Name"), " studio");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(2));
    const second = fake.services[":slug"].$put.mock.calls[1] as unknown as [
      { json: { rules: unknown[]; name: string } },
    ];
    expect(second[0].json.rules.length).toBe(1);
    expect(second[0].json.name).toBe("Web design studio");
  });
});
