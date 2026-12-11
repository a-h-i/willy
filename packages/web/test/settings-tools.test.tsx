import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToolsSection } from "../src/settings/tools/tools-section";
import { renderWithClient, reply } from "./helpers";

const SCHEMA = { type: "object", properties: { domain: { type: "string" } } };
const MAP = [{ kind: "company_site", value: "/site", url: "/site" }];
const saved = (over: Record<string, unknown> = {}) => ({
  id: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8b01",
  name: "http.company_lookup",
  description: "Looks a company up",
  method: "GET",
  url: "https://api.example.com/v1/{{input.domain}}",
  headers: { Authorization: "Bearer {{secret.LOOKUP_KEY}}" },
  body: null,
  sideEffect: false,
  inputSchema: SCHEMA,
  findingMap: MAP,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...over,
});

function fakeTools(initial: ReturnType<typeof saved>[], post?: () => unknown) {
  const list = mock(async () => reply(200, initial));
  const create = mock(
    async (arg: { json: object }) =>
      post?.() ?? reply(201, saved(arg.json as Record<string, unknown>)),
  );
  const update = mock(async (arg: { json: object }) =>
    reply(200, saved(arg.json as Record<string, unknown>)),
  );
  const remove = mock(async () => reply(204));
  return {
    create,
    update,
    remove,
    client: {
      "http-tools": { $get: list, $post: create, ":id": { $put: update, $delete: remove } },
    },
  };
}

/** Sets a field's text at once; `user.type` reads `{` as a key. */
async function fill(user: ReturnType<typeof userEvent.setup>, el: HTMLElement, text: string) {
  await user.clear(el);
  await user.click(el);
  await user.paste(text);
}

describe("settings tools", () => {
  test("lists each tool with its method, URL and description", async () => {
    renderWithClient(<ToolsSection />, fakeTools([saved()]).client);

    const list = within(await screen.findByRole("list", { name: "HTTP tools" }));
    expect(list.getByText("http.company_lookup")).toBeTruthy();
    expect(list.getByText("GET https://api.example.com/v1/{{input.domain}}")).toBeTruthy();
    expect(list.getByText("Looks a company up")).toBeTruthy();
  });

  test("with no tools it says so", async () => {
    renderWithClient(<ToolsSection />, fakeTools([]).client);

    expect(await screen.findByText("No HTTP tools yet.")).toBeTruthy();
  });

  test("adding a valid tool posts the parsed definition", async () => {
    const fake = fakeTools([]);
    renderWithClient(<ToolsSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Add tool" }));
    const form = within(screen.getByRole("form", { name: "Add tool" }));
    await fill(user, form.getByLabelText("Name"), "http.company_lookup");
    await fill(user, form.getByLabelText("Description"), "Looks a company up");
    await fill(user, form.getByLabelText("URL"), "https://api.example.com/v1/{{input.domain}}");
    await fill(user, form.getByLabelText("Headers"), "Authorization: Bearer {{secret.LOOKUP_KEY}}");
    await fill(user, form.getByLabelText("Input schema"), JSON.stringify(SCHEMA));
    await fill(user, form.getByLabelText("Finding map"), JSON.stringify(MAP));
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.create).toHaveBeenCalledTimes(1));
    expect(fake.create).toHaveBeenCalledWith({
      json: {
        name: "http.company_lookup",
        description: "Looks a company up",
        method: "GET",
        url: "https://api.example.com/v1/{{input.domain}}",
        headers: { Authorization: "Bearer {{secret.LOOKUP_KEY}}" },
        body: null,
        sideEffect: false,
        inputSchema: SCHEMA,
        findingMap: MAP,
      },
    });
  });

  test("a rule the shared schema breaks shows under its field and blocks the save", async () => {
    const fake = fakeTools([]);
    renderWithClient(<ToolsSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Add tool" }));
    const form = within(screen.getByRole("form", { name: "Add tool" }));
    await fill(user, form.getByLabelText("Name"), "company_lookup");
    await fill(user, form.getByLabelText("URL"), "https://api.example.com/{{secret.KEY}}");

    expect(await form.findByText("must start with http. and a name")).toBeTruthy();
    expect(form.getByText("must not hold a secret; send it in a header or the body")).toBeTruthy();
    await user.click(form.getByRole("button", { name: "Save" }));
    expect(fake.create).not.toHaveBeenCalled();
  });

  test("a JSON field that does not parse says so under it", async () => {
    renderWithClient(<ToolsSection />, fakeTools([]).client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Add tool" }));
    const form = within(screen.getByRole("form", { name: "Add tool" }));
    await fill(user, form.getByLabelText("Finding map"), "[{");

    expect(await form.findByText("Not valid JSON")).toBeTruthy();
  });

  test("a name another tool has shows under the name", async () => {
    const taken = () =>
      reply(409, {
        error: "name_taken",
        issues: [
          { path: ["name"], message: "Another HTTP tool has this name; choose a new name." },
        ],
      });
    const fake = fakeTools([], taken);
    renderWithClient(<ToolsSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Add tool" }));
    const form = within(screen.getByRole("form", { name: "Add tool" }));
    await fill(user, form.getByLabelText("Name"), "http.company_lookup");
    await fill(user, form.getByLabelText("Description"), "Looks a company up");
    await fill(user, form.getByLabelText("URL"), "https://api.example.com/v1");
    await fill(user, form.getByLabelText("Finding map"), JSON.stringify(MAP));
    await user.click(form.getByRole("button", { name: "Save" }));

    expect(
      await form.findByText("Another HTTP tool has this name; choose a new name."),
    ).toBeTruthy();
    expect(fake.create).toHaveBeenCalledTimes(1);
  });

  test("editing a tool puts the changed definition", async () => {
    const fake = fakeTools([saved()]);
    renderWithClient(<ToolsSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Edit http.company_lookup" }));
    const form = within(await screen.findByRole("form", { name: "Edit http.company_lookup" }));
    await fill(user, form.getByLabelText("Description"), "Finds a company");
    await user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.update).toHaveBeenCalledTimes(1));
    expect(fake.update).toHaveBeenCalledWith({
      param: { id: saved().id },
      json: {
        name: "http.company_lookup",
        description: "Finds a company",
        method: "GET",
        url: "https://api.example.com/v1/{{input.domain}}",
        headers: { Authorization: "Bearer {{secret.LOOKUP_KEY}}" },
        body: null,
        sideEffect: false,
        inputSchema: SCHEMA,
        findingMap: MAP,
      },
    });
  });

  test("deleting asks first, then deletes", async () => {
    const fake = fakeTools([saved()]);
    renderWithClient(<ToolsSection />, fake.client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Delete http.company_lookup" }));
    expect(fake.remove).not.toHaveBeenCalled();
    const dialog = within(
      await screen.findByRole("dialog", { name: "Delete http.company_lookup?" }),
    );
    await user.click(dialog.getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(fake.remove).toHaveBeenCalledWith({ param: { id: saved().id } }));
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
  });
});
