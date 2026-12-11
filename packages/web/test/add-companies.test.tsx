import { describe, expect, mock, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AddCompaniesSection } from "../src/settings/companies/add-companies";
import { renderWithClient, reply } from "./helpers";

const COMPANY_ID = "0b8f5f0a-2c1e-4c55-8d1c-6c0a1f6f7a01";
const RUN_ID = "9d2a7c11-5e0b-4a37-b0c4-3e7d1a9c2b22";

function fakeClient(
  post: ReturnType<typeof mock>,
  batch: ReturnType<typeof mock> = mock(async () => reply(200, {})),
  preview: ReturnType<typeof mock> = mock(async () => reply(200, { results: [], duplicates: 0 })),
) {
  const batchPost = (arg: { json: { dryRun?: boolean } }) =>
    arg.json.dryRun ? preview(arg) : batch(arg);
  return {
    manual: { companies: { $post: post, batch: { $post: batchPost } } },
    settings: {
      blocklist: {
        $get: mock(async () => reply(200, { domains: ["spam.io"] })),
        $put: mock(async () => reply(200, { domains: [] })),
      },
    },
  };
}

function renderSection(
  fake: ReturnType<typeof fakeClient>,
  onUnsavedChange?: (u: boolean) => void,
) {
  const root = createRootRoute({
    component: () => <AddCompaniesSection onUnsavedChange={onUnsavedChange} />,
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  renderWithClient(<RouterProvider router={router} />, fake);
}

async function renderPanel(
  post: ReturnType<typeof mock>,
  extra: {
    batch?: ReturnType<typeof mock>;
    preview?: ReturnType<typeof mock>;
    onUnsavedChange?: (u: boolean) => void;
  } = {},
) {
  renderSection(fakeClient(post, extra.batch, extra.preview), extra.onUnsavedChange);
  const form = within(await screen.findByRole("form", { name: "Add company" }));
  return { form };
}

describe("add companies", () => {
  test("says that each add runs the Manual pipeline and links to the pipelines", async () => {
    await renderPanel(mock(async () => reply(201, {})));

    const link = await screen.findByRole("link", { name: "Pipelines" });
    expect(link.getAttribute("href")).toBe("/pipelines");
    expect(link.parentElement?.textContent).toBe(
      "Each add runs the Manual pipeline. Scheduled sources run as pipelines: turn one on or off, or change how often it runs, on its pipeline's Schedule node in Pipelines.",
    );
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
    const { form } = await renderPanel(post);
    const user = userEvent.setup();

    await user.type(form.getByLabelText("Domain"), "https://www.acme-tools.io/x");
    await user.click(form.getByRole("button", { name: "Add company" }));

    const status = await form.findByRole("status");
    expect(post).toHaveBeenCalledWith({ json: { domain: "acme-tools.io" } });
    expect((form.getByLabelText("Domain") as HTMLInputElement).value).toBe("");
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

  test("a typed domain reports itself unsaved until it is added", async () => {
    const post = mock(async () => reply(201, { companyId: COMPANY_ID, runId: RUN_ID }));
    const onUnsavedChange = mock((_u: boolean) => {});
    const { form } = await renderPanel(post, { onUnsavedChange });
    const user = userEvent.setup();

    await user.type(form.getByLabelText("Domain"), "acme-tools.io");
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(true));

    await user.click(form.getByRole("button", { name: "Add company" }));
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(false));
  });
});

describe("adding many companies at once", () => {
  const KNOWN_ID = "7c3d1e22-9a4b-4f6e-8d21-1b2c3d4e5f66";

  async function openMany(
    batch: ReturnType<typeof mock>,
    onUnsavedChange?: (u: boolean) => void,
    preview?: ReturnType<typeof mock>,
  ) {
    await renderPanel(
      mock(async () => reply(201, {})),
      { batch, onUnsavedChange, preview },
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add many" }));
    const form = within(await screen.findByRole("form", { name: "Add many companies" }));
    return { form, user };
  }

  test("a pasted list previews what is valid, which entries are invalid and why", async () => {
    const batch = mock(async () => reply(200, {}));
    const { form, user } = await openMany(batch);

    await user.type(
      form.getByLabelText("Domains"),
      "acme.io, beta.dev;ACME.io{Enter}github.com nope",
    );

    const preview = await screen.findByRole("status", { name: "Preview" });
    await waitFor(() => expect(preview.textContent).toContain("2 valid, 2 invalid, 1 duplicate"));
    const invalid = within(form.getByRole("list", { name: "Invalid entries" })).getAllByRole(
      "listitem",
    );
    expect(invalid.map((li) => li.textContent)).toEqual([
      "github.com: That site hosts many companies' pages; enter the company's own domain.",
      "nope: Enter a domain, such as example.com.",
    ]);
    expect(batch).not.toHaveBeenCalled();
  });

  test("the preview flags known and blocked domains from a dry run", async () => {
    const preview = mock(async () =>
      reply(200, {
        results: [
          {
            input: "known.io",
            domain: "known.io",
            outcome: "exists",
            message: "Already found by YC directory on 2026-11-02.",
            companyId: KNOWN_ID,
          },
          {
            input: "spam.io",
            domain: "spam.io",
            outcome: "blocklisted",
            message: "On your domain blocklist.",
            companyId: null,
          },
          { input: "new.io", domain: "new.io", outcome: "added", message: null, companyId: null },
        ],
        duplicates: 0,
      }),
    );
    const batch = mock(async () => reply(200, {}));
    const { form, user } = await openMany(batch, undefined, preview);

    await user.type(form.getByLabelText("Domains"), "known.io spam.io new.io");

    const list = await screen.findByRole("list", { name: "Known or blocked entries" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([
      "known.io: Already found by YC directory on 2026-11-02.",
      "spam.io: On your domain blocklist.",
    ]);
    expect((await screen.findByRole("status", { name: "Preview" })).textContent).toBe(
      "1 valid, 2 known or blocked",
    );
    expect(preview).toHaveBeenLastCalledWith({
      json: { entries: ["known.io", "spam.io", "new.io"], dryRun: true },
    });
    expect(batch).not.toHaveBeenCalled();
  });

  test("more than 500 entries are refused under the field before sending", async () => {
    const batch = mock(async () => reply(200, {}));
    const { form, user } = await openMany(batch);

    const many = Array.from({ length: 501 }, (_, i) => `co${i}.io`).join(" ");
    await user.click(form.getByLabelText("Domains"));
    await user.paste(many);
    expect(await screen.findByText("At most 500 domains at once; this list has 501.")).toBeTruthy();
    await user.click(form.getByRole("button", { name: /^Add \d+ companies$/ }));
    expect(batch).not.toHaveBeenCalled();
  });

  test("a submitted batch sends its entries and lists each outcome with lead links", async () => {
    const batch = mock(async () =>
      reply(200, {
        results: [
          {
            input: "acme.io",
            domain: "acme.io",
            outcome: "added",
            message: null,
            companyId: COMPANY_ID,
          },
          {
            input: "known.io",
            domain: "known.io",
            outcome: "exists",
            message: "Already found by YC directory on 2026-11-02.",
            companyId: KNOWN_ID,
          },
          {
            input: "spam.io",
            domain: "spam.io",
            outcome: "blocklisted",
            message: "On your domain blocklist.",
            companyId: null,
          },
          {
            input: "nope",
            domain: null,
            outcome: "invalid",
            message: "Enter a domain, such as example.com.",
            companyId: null,
          },
        ],
        duplicates: 0,
      }),
    );
    const { form, user } = await openMany(batch);

    await user.type(form.getByLabelText("Domains"), "acme.io known.io spam.io nope");
    await user.click(form.getByRole("button", { name: "Add 3 companies" }));

    const results = await screen.findByRole("list", { name: "Batch results" });
    expect(batch).toHaveBeenCalledWith({
      json: { entries: ["acme.io", "known.io", "spam.io", "nope"] },
    });
    const rows = within(results).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      "acme.ioaddedOpen the lead",
      "known.ioalready foundAlready found by YC directory on 2026-11-02.Open the lead",
      "spam.ioon blocklistOn your domain blocklist.",
      "nopeinvalidEnter a domain, such as example.com.",
    ]);
    const links = rows.map((r) => within(r).queryByRole("link")?.getAttribute("href"));
    expect(links).toEqual([`/leads/${COMPANY_ID}`, `/leads/${KNOWN_ID}`, undefined, undefined]);
    expect((form.getByLabelText("Domains") as HTMLTextAreaElement).value).toBe("");
  });

  test("a typed batch reports itself unsaved until it is added", async () => {
    const batch = mock(async () => reply(200, { results: [], duplicates: 0 }));
    const onUnsavedChange = mock((_u: boolean) => {});
    const { form, user } = await openMany(batch, onUnsavedChange);

    await user.type(form.getByLabelText("Domains"), "acme.io beta.dev");
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(true));

    await user.click(form.getByRole("button", { name: "Add 2 companies" }));
    await waitFor(() => expect(batch).toHaveBeenCalled());
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(false));
  });

  test("an uploaded CSV fills the list from its domain column", async () => {
    const batch = mock(async () => reply(200, {}));
    const { form, user } = await openMany(batch);

    const csv = new File(["Name,Website\nAcme,https://acme.io\nBeta,beta.dev\n"], "leads.csv", {
      type: "text/csv",
    });
    await user.upload(form.getByLabelText("Upload a .txt or .csv file"), csv);

    await waitFor(() =>
      expect((form.getByLabelText("Domains") as HTMLTextAreaElement).value).toBe(
        "https://acme.io\nbeta.dev",
      ),
    );
    expect((await screen.findByRole("status", { name: "Preview" })).textContent).toContain(
      "2 valid",
    );
  });
  test("a batch the Manual pipeline did not finish shows the reason", async () => {
    const reason = "the Manual pipeline did not finish in the request";
    const batch = mock(async () => reply(409, { error: "manual_pipeline", reason }));
    const { form, user } = await openMany(batch);

    await user.type(form.getByLabelText("Domains"), "acme.io");
    await user.click(form.getByRole("button", { name: "Add 1 company" }));
    await waitFor(() =>
      expect(form.getByRole("alert").textContent).toBe(`Could not add the companies: ${reason}.`),
    );
  });

  test("a CSV with a name column sends its names, until the list is edited", async () => {
    const batch = mock(async () => reply(200, { results: [], duplicates: 0 }));
    const { form, user } = await openMany(batch);
    const csv = new File(["Company,Website\nAcme,https://acme.io\n,beta.dev\n"], "leads.csv", {
      type: "text/csv",
    });
    const domains = form.getByLabelText("Domains") as HTMLTextAreaElement;

    await user.upload(form.getByLabelText("Upload a .txt or .csv file"), csv);
    await waitFor(() => expect(domains.value).toBe("https://acme.io\nbeta.dev"));
    await user.click(form.getByRole("button", { name: "Add 2 companies" }));
    await waitFor(() =>
      expect(batch).toHaveBeenCalledWith({
        json: { entries: [{ input: "https://acme.io", name: "Acme" }, { input: "beta.dev" }] },
      }),
    );

    await user.upload(form.getByLabelText("Upload a .txt or .csv file"), csv);
    await waitFor(() => expect(domains.value).toBe("https://acme.io\nbeta.dev"));
    await user.type(domains, "{End}{Enter}gamma.de");
    await user.click(form.getByRole("button", { name: "Add 3 companies" }));
    await waitFor(() =>
      expect(batch).toHaveBeenLastCalledWith({
        json: { entries: ["https://acme.io", "beta.dev", "gamma.de"] },
      }),
    );
  });
});

describe("the domain blocklist", () => {
  test("blocklist save is disabled while the list has not loaded", async () => {
    const fake = fakeClient(mock(async () => reply(201, {})));
    fake.settings.blocklist.$get = mock(async () => reply(500, {}));
    renderSection(fake);

    expect(await screen.findByText("Could not load the blocklist.")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Save blocklist" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(fake.settings.blocklist.$put).not.toHaveBeenCalled();
  });

  test("the blocklist cannot be edited until it has loaded", async () => {
    const fake = fakeClient(mock(async () => reply(201, {})));
    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.settings.blocklist.$get = mock(async () => {
      await pending;
      return reply(200, { domains: ["spam.io"] });
    });
    renderSection(fake);
    const box = (await screen.findByLabelText("Blocked domains")) as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);

    release();
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.value).toBe("spam.io");
  });

  test("an unsaved blocklist reports itself", async () => {
    const onUnsavedChange = mock((_: boolean) => {});
    renderSection(fakeClient(mock(async () => reply(201, {}))), onUnsavedChange);
    const user = userEvent.setup();

    const box = await screen.findByLabelText("Blocked domains");
    await waitFor(() => expect((box as HTMLTextAreaElement).disabled).toBe(false));
    await user.type(box, "x.example");
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(true));
  });

  test("blocklist saves one trimmed domain per line", async () => {
    const fake = fakeClient(mock(async () => reply(201, {})));
    renderSection(fake);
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
