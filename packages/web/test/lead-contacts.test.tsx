import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { reply } from "./helpers";
import { contactedLead, fakeLead, ID, renderLead } from "./lead-fixtures";

const AT = "2026-11-20T10:00:00.000Z";
const LINKEDIN = "https://linkedin.com/in/willy-loman";
const SITE = "https://loman.example/team/willy";

const contactUrl = (overrides: Record<string, unknown> = {}) => ({
  url: SITE,
  kind: "company_site",
  scrape: "allowed",
  verified: false,
  sources: [{ source: "leader_signal", label: "Leader signal", seenAt: AT }],
  ...overrides,
});

const contact = (overrides: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  name: "Willy Loman",
  title: "CTO",
  roleKinds: ["technical"],
  email: null,
  emailSource: null,
  knownPersonally: false,
  urls: [contactUrl()],
  matchedProfiles: [],
  proposedFor: [],
  updatedAt: AT,
  ...overrides,
});

const hiddenRow = (name: string) => ({
  id: crypto.randomUUID(),
  name,
  hiddenAt: AT,
  hiddenBy: { id: crypto.randomUUID(), name: "Linda Loman" },
});

const view = (
  contacts: unknown[],
  hidden: unknown[] = [],
  peopleSearchUrl: string | null = null,
) => ({ contacts, hidden, peopleSearchUrl });

/** A lead whose contacts answer from `views` in turn, with the contact writes mocked. */
function withContacts(
  views: unknown[],
  over: { post?: () => unknown; patch?: () => unknown } = {},
) {
  const base = fakeLead([contactedLead()]);
  let call = 0;
  const get = mock(async () => reply(200, views[Math.min(call++, views.length - 1)]));
  const post = mock(async (_request?: unknown) =>
    (over.post ?? (() => reply(201, { contact: contact() })))(),
  );
  const patch = mock(async (_request?: unknown) =>
    (over.patch ?? (() => reply(200, { contact: contact() })))(),
  );
  const hide = mock(async (_request?: unknown) => reply(200, { unchanged: false }));
  const unhide = mock(async (_request?: unknown) => reply(200, { unchanged: false }));
  const verify = mock(async (_request?: unknown) => reply(200, { unchanged: false }));
  const fake = {
    ...base,
    leads: {
      ":companyId": { ...base.leads[":companyId"], contacts: { $get: get, $post: post } },
    },
    contacts: {
      ":id": {
        $patch: patch,
        hide: { $post: hide },
        unhide: { $post: unhide },
        urls: { verify: { $post: verify } },
      },
    },
  };
  return { fake, get, post, patch, hide, unhide, verify };
}

const card = async () => within(await screen.findByRole("region", { name: "Contacts" }));

describe("the contacts card", () => {
  test("each contact is a sheet with its URLs, badges and dates", async () => {
    const first = contact({
      email: "willy@loman.example",
      emailSource: "user",
      roleKinds: ["technical", "founder"],
      matchedProfiles: [{ id: crypto.randomUUID(), name: "Seed SaaS" }],
      urls: [
        contactUrl({
          sources: [
            { source: "leader_signal", label: "Leader signal", seenAt: AT },
            { source: "user", label: "Linda Loman", seenAt: "2026-11-25T10:00:00.000Z" },
          ],
        }),
      ],
    });
    const second = contact({ name: "Biff Loman", title: null, urls: [] });
    const { fake } = withContacts([view([first, second], [], "https://search.example/q")]);
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("Willy Loman")).toBeTruthy();
    expect(c.getByText("CTO")).toBeTruthy();
    expect(c.getByText("Technical")).toBeTruthy();
    expect(c.getByText("Founder")).toBeTruthy();
    expect(c.getByText(/willy@loman\.example/)).toBeTruthy();
    expect(c.getByText("Seed SaaS")).toBeTruthy();
    expect(c.getByRole("link", { name: SITE })).toBeTruthy();
    expect(c.getByText("Leader signal · 20 Nov")).toBeTruthy();
    expect(c.getByText("Linda Loman · 25 Nov")).toBeTruthy();
    expect(c.getByText("1 / 2")).toBeTruthy();
    expect(c.getByRole("link", { name: /people search|find people/i })).toBeTruthy();
    await user.click(c.getByRole("button", { name: "Next sheet" }));
    expect(c.getByText("Biff Loman")).toBeTruthy();
    expect(c.getByText("2 / 2")).toBeTruthy();
  });

  test("a LinkedIn URL shows not scraped", async () => {
    const { fake } = withContacts([
      view([
        contact({ urls: [contactUrl({ url: LINKEDIN, kind: "linkedin", scrape: "blocked" })] }),
      ]),
    ]);
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("not scraped")).toBeTruthy();
  });

  test("an unverified URL offers Mark verified and a verified one does not", async () => {
    const { fake, verify } = withContacts([
      view([
        contact({
          urls: [
            contactUrl({ url: SITE, verified: false }),
            contactUrl({ url: "https://github.com/wloman", kind: "github", verified: true }),
          ],
        }),
      ]),
    ]);
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    expect(await c.findAllByRole("button", { name: /^Mark .* verified$/ })).toHaveLength(1);
    expect(c.getAllByText("unverified")).toHaveLength(1);
    await user.click(c.getByRole("button", { name: `Mark ${SITE} verified` }));
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
    expect(verify.mock.calls[0]?.[0]).toMatchObject({ json: { url: SITE } });
  });

  test("Remove takes a URL off the contact", async () => {
    const { fake, patch } = withContacts([view([contact()])]);
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: `Remove ${SITE}` }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0]?.[0]).toMatchObject({ json: { removeUrls: [SITE] } });
  });

  test("adding a contact without a URL or I know this person shows the error under the field and sends nothing", async () => {
    const { fake, post } = withContacts([view([contact()])]);
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Add contact" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add contact" }));
    await user.type(dialog.getByLabelText("Name"), "Biff Loman");
    await user.click(dialog.getByRole("button", { name: "Save contact" }));
    const urls = dialog.getByLabelText("URLs");
    expect(urls.getAttribute("aria-invalid")).toBe("true");
    expect(dialog.getByText("Add a URL, or tick I know this person.")).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });

  test("a valid new contact is sent with its URLs", async () => {
    const { fake, post } = withContacts([view([contact()])]);
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Add contact" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add contact" }));
    await user.type(dialog.getByLabelText("Name"), "Biff Loman");
    await user.type(dialog.getByLabelText("URLs"), "https://example.org/biff");
    await user.click(dialog.getByRole("button", { name: "Save contact" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]?.[0]).toMatchObject({
      param: { companyId: ID },
      json: { name: "Biff Loman", addUrls: ["https://example.org/biff"] },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
  });

  test("a bad email is flagged as you type", async () => {
    const { fake } = withContacts([view([contact()])]);
    const user = userEvent.setup();
    renderLead(fake);
    await user.click(await (await card()).findByRole("button", { name: "Add contact" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add contact" }));
    await user.type(dialog.getByLabelText("Email"), "not-an-email");
    expect(dialog.getByLabelText("Email").getAttribute("aria-invalid")).toBe("true");
    expect(dialog.getByText("Enter a valid email address.")).toBeTruthy();
  });

  test("hiding asks first and the contact moves to Hidden", async () => {
    const willy = contact();
    const { fake, hide } = withContacts([view([willy]), view([], [hiddenRow("Willy Loman")])]);
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Hide Willy Loman" }));
    expect(hide).not.toHaveBeenCalled();
    const dialog = within(await screen.findByRole("dialog", { name: "Hide Willy Loman?" }));
    expect(dialog.getByText("Agents will not add this person again.")).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(hide).toHaveBeenCalledTimes(1));
    expect(hide.mock.calls[0]?.[0]).toMatchObject({ param: { id: willy.id } });
    expect(await c.findByText("Hidden (1)")).toBeTruthy();
    expect(c.queryByRole("button", { name: "Hide Willy Loman" })).toBeNull();
  });

  test("Unhide brings a hidden contact back", async () => {
    const row = hiddenRow("Biff Loman");
    const { fake, unhide } = withContacts([
      view([], [row]),
      view([contact({ name: "Biff Loman", id: row.id })]),
    ]);
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByText("Hidden (1)"));
    await user.click(c.getByRole("button", { name: "Unhide Biff Loman" }));
    await waitFor(() => expect(unhide).toHaveBeenCalledTimes(1));
    expect(unhide.mock.calls[0]?.[0]).toMatchObject({ param: { id: row.id } });
    expect(await c.findByRole("button", { name: "Hide Biff Loman" })).toBeTruthy();
  });

  test("a 409 contact_name_taken offers to open that contact", async () => {
    const willy = contact();
    const biff = contact({ name: "Biff Loman", title: "CEO" });
    const { fake } = withContacts([view([willy, biff])], {
      patch: () => reply(409, { error: "contact_name_taken", contactId: biff.id }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Edit Willy Loman" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit Willy Loman" }));
    const name = dialog.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Biff Loman");
    await user.click(dialog.getByRole("button", { name: "Save contact" }));
    expect(await dialog.findByText("A contact with this name already exists.")).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Open Biff Loman" }));
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(c.getByText("CEO")).toBeTruthy();
    expect(c.getByText("2 / 2")).toBeTruthy();
  });

  test("no contacts shows the empty state with Add contact", async () => {
    const { fake } = withContacts([view([])]);
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("No contacts yet")).toBeTruthy();
    expect(c.getByRole("button", { name: "Add contact" })).toBeTruthy();
    expect(c.queryByText("Hidden (0)")).toBeNull();
  });

  test("removing the last URL of a contact not known personally says why", async () => {
    const { fake } = withContacts([view([contact()])], {
      patch: () => reply(409, { error: "contact_needs_url" }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: `Remove ${SITE}` }));
    expect(
      await c.findByText("A contact needs a URL, or tick I know this person in Edit."),
    ).toBeTruthy();
  });

  test("a URL over the cap shows the reason under the URL field", async () => {
    const { fake } = withContacts([view([contact()])], {
      patch: () =>
        reply(400, {
          error: "invalid",
          issues: [{ path: ["addUrls"], message: "a contact shows at most 20 URLs" }],
        }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Add URL" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add URL to Willy Loman" }));
    await user.type(dialog.getByLabelText("URL"), "https://example.org/w");
    await user.click(dialog.getByRole("button", { name: "Add URL" }));
    expect(await dialog.findByText("a contact shows at most 20 URLs")).toBeTruthy();
    expect(dialog.getByLabelText("URL").getAttribute("aria-invalid")).toBe("true");
  });

  test("a URL that is not http(s) is refused under the field and sends nothing", async () => {
    const { fake, patch } = withContacts([view([contact()])]);
    const user = userEvent.setup();
    renderLead(fake);
    await user.click(await (await card()).findByRole("button", { name: "Add URL" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add URL to Willy Loman" }));
    await user.type(dialog.getByLabelText("URL"), "ftp://example.org/w");
    await user.click(dialog.getByRole("button", { name: "Add URL" }));
    expect(dialog.getByLabelText("URL").getAttribute("aria-invalid")).toBe("true");
    expect(patch).not.toHaveBeenCalled();
  });

  test("a new contact sends every field it was given", async () => {
    const { fake, post } = withContacts([view([contact()])]);
    const user = userEvent.setup();
    renderLead(fake);
    await user.click(await (await card()).findByRole("button", { name: "Add contact" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add contact" }));
    await user.type(dialog.getByLabelText("Name"), "Biff Loman");
    await user.type(dialog.getByLabelText("Title"), "Head of sales");
    await user.type(dialog.getByLabelText("Email"), "biff@loman.example");
    await user.click(dialog.getByLabelText("Sales"));
    await user.click(dialog.getByLabelText("Executive"));
    await user.click(dialog.getByLabelText("I know this person"));
    await user.click(dialog.getByRole("button", { name: "Save contact" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]?.[0]).toEqual({
      param: { companyId: ID },
      json: {
        name: "Biff Loman",
        title: "Head of sales",
        email: "biff@loman.example",
        roleKinds: ["sales", "executive"],
        knownPersonally: true,
        addUrls: [],
      },
    });
  });

  test("an edit sends only the changed fields, a cleared one as null", async () => {
    const willy = contact({ email: "willy@loman.example", emailSource: "user" });
    const { fake, patch } = withContacts([view([willy])]);
    const user = userEvent.setup();
    renderLead(fake);
    await user.click(await (await card()).findByRole("button", { name: "Edit Willy Loman" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit Willy Loman" }));
    const title = dialog.getByLabelText("Title");
    await user.clear(title);
    await user.type(title, "CEO");
    await user.clear(dialog.getByLabelText("Email"));
    await user.click(dialog.getByRole("button", { name: "Save contact" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0]?.[0]).toEqual({
      param: { id: willy.id },
      json: { title: "CEO", email: null },
    });
  });

  test("an edit sends every changed field", async () => {
    const willy = contact({ email: "willy@loman.example", emailSource: "user" });
    const { fake, patch } = withContacts([view([willy])]);
    const user = userEvent.setup();
    renderLead(fake);
    await user.click(await (await card()).findByRole("button", { name: "Edit Willy Loman" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit Willy Loman" }));
    const name = dialog.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "William Loman");
    const title = dialog.getByLabelText("Title");
    await user.clear(title);
    await user.type(title, "CEO");
    await user.clear(dialog.getByLabelText("Email"));
    await user.click(dialog.getByLabelText("Executive"));
    await user.click(dialog.getByLabelText("I know this person"));
    await user.click(dialog.getByRole("button", { name: "Save contact" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0]?.[0]).toEqual({
      param: { id: willy.id },
      json: {
        name: "William Loman",
        title: "CEO",
        email: null,
        roleKinds: ["technical", "executive"],
        knownPersonally: true,
      },
    });
  });

  test("Escape does not discard unsaved contact edits", async () => {
    const { fake } = withContacts([view([contact()])]);
    const user = userEvent.setup();
    renderLead(fake);
    await user.click(await (await card()).findByRole("button", { name: "Add contact" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add contact" }));
    await user.type(dialog.getByLabelText("Name"), "Biff");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Add contact" })).toBeTruthy();
  });
});
