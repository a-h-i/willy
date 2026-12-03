import { describe, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { reply } from "./helpers";
import { contactedLead, fakeLead, ID, renderLead } from "./lead-fixtures";

const AT = "2026-11-20T10:00:00.000Z";
const WILLY = "7b0c2f6e-4d1a-4a3e-9c11-0a1b2c3d4e01";
const BIFF = "7b0c2f6e-4d1a-4a3e-9c11-0a1b2c3d4e02";
const AUTHOR = { id: "0b1d6f4e-6a52-4c71-9a0e-3d2f8c1a7b01", name: "Ahmed" };

const contact = (id: string, name: string, roleKinds: string[]) => ({
  id,
  name,
  title: null,
  roleKinds,
  email: null,
  emailSource: null,
  knownPersonally: false,
  urls: [],
  matchedProfiles: [],
  proposedFor: [],
  updatedAt: AT,
});

const CONTACTS = {
  contacts: [contact(WILLY, "Willy Loman", ["technical"]), contact(BIFF, "Biff Loman", ["sales"])],
  hidden: [],
  peopleSearchUrl: null,
};

const draft = (overrides: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  seq: 1,
  service: { slug: "devops", name: "DevOps" },
  roleKind: "technical",
  contact: { id: WILLY, name: "Willy Loman", roleKinds: ["technical"] },
  channels: {
    email: { subject: "Your deploys", body: "Hello Willy, about your deploys." },
    linkedinNote: "Hi Willy, a note.",
    linkedinFollowup: "Following up.",
  },
  author: AUTHOR,
  via: "Claude Code",
  model: null,
  fit: { id: crypto.randomUUID(), score: 72, at: "2026-11-18T10:00:00.000Z" },
  createdAt: AT,
  supersededAt: null,
  basedOnId: null,
  ...overrides,
});

const slot = (overrides: Record<string, unknown> = {}) => ({
  service: { slug: "devops", name: "DevOps", fitScore: 80, passing: true },
  roleKind: "technical",
  addressee: { id: WILLY, name: "Willy Loman" },
  state: "missing",
  outdated: [],
  current: null,
  versions: 0,
  ...overrides,
});

const slotsOf = (suggested: unknown[], noLongerSuggested: unknown[] = []) => ({
  suggested,
  noLongerSuggested,
});

function withDrafts(
  slots: unknown,
  over: {
    post?: (request: unknown) => unknown;
    versions?: (request: { param: unknown; query: Record<string, string> }) => unknown;
    slotsAfter?: unknown;
  } = {},
) {
  const base = fakeLead([contactedLead()]);
  let calls = 0;
  const get = mock(async () =>
    reply(200, calls++ > 0 && over.slotsAfter ? over.slotsAfter : slots),
  );
  const post = mock(async (request?: unknown) => (over.post ? over.post(request) : reply(201, {})));
  const versions = mock(async (request: { param: unknown; query: Record<string, string> }) =>
    over.versions ? over.versions(request) : reply(200, { items: [], nextCursor: null }),
  );
  const fake = {
    ...base,
    leads: {
      ":companyId": {
        ...base.leads[":companyId"],
        contacts: {
          ...base.leads[":companyId"].contacts,
          $get: mock(async () => reply(200, CONTACTS)),
        },
        drafts: { $get: get, $post: post, versions: { $get: versions } },
      },
    },
  };
  return { fake, get, post, versions };
}

const card = async () => within(await screen.findByRole("region", { name: "Drafts" }));

describe("the drafts card", () => {
  test("the picker lists passing services first and each role with its addressee", async () => {
    const { fake } = withDrafts(
      slotsOf([
        slot({
          service: { slug: "web", name: "Web performance", fitScore: 60, passing: true },
          roleKind: "sales",
          addressee: { id: BIFF, name: "Biff Loman" },
        }),
        slot(),
        slot({
          roleKind: "founder",
          addressee: { id: BIFF, name: "Biff Loman" },
          state: "current",
          current: draft(),
          versions: 1,
        }),
      ]),
    );
    renderLead(fake);
    const c = await card();
    const picker = await c.findByRole("navigation", { name: "Draft slots" });
    const buttons = within(picker).getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "DevOps: Technical, Willy Loman, Missing",
      "DevOps: Founder, Biff Loman, Current",
      "Web performance: Sales, Biff Loman, Missing",
    ]);
    const names = within(picker)
      .getAllByRole("heading")
      .map((h) => h.textContent);
    expect(names[0]).toContain("DevOps");
    expect(names[0]).toContain("80");
    expect(names[1]).toContain("Web performance");
  });

  test("slots no longer suggested show the service's real state and fit score", async () => {
    const { fake } = withDrafts(
      slotsOf(
        [slot()],
        [
          slot({
            service: { slug: "web", name: "Web performance", fitScore: 31.5, passing: false },
            addressee: null,
            state: "current",
            current: draft({ service: { slug: "web", name: "Web performance" } }),
            versions: 1,
          }),
        ],
      ),
    );
    renderLead(fake);
    const c = await card();
    const picker = await c.findByRole("navigation", { name: "Draft slots" });
    expect(
      within(picker).getByRole("button", {
        name: /Web performance: Technical, no addressee, No longer suggested/,
      }),
    ).toBeTruthy();
    expect(within(picker).getByText(/Web performance/).textContent).toContain("not passing");
    expect(within(picker).getByText(/Web performance/).textContent).toContain("31.5");
  });

  test("the email tab shows subject and body with a character count", async () => {
    const current = draft();
    const { fake } = withDrafts(slotsOf([slot({ state: "current", current, versions: 1 })]));
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("Your deploys")).toBeTruthy();
    expect(c.getByText("Hello Willy, about your deploys.")).toBeTruthy();
    expect(c.getByText("12 characters")).toBeTruthy();
    expect(c.getByText("32 characters")).toBeTruthy();
    expect(c.getByRole("tab", { name: "Email" })).toBeTruthy();
    expect(c.getByRole("tab", { name: "LinkedIn note" })).toBeTruthy();
    expect(c.getByRole("tab", { name: "LinkedIn follow-up" })).toBeTruthy();
  });

  test("Copy puts the channel's text on the clipboard", async () => {
    const { fake } = withDrafts(
      slotsOf([slot({ state: "current", current: draft(), versions: 1 })]),
    );
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Copy subject" }));
    expect(await navigator.clipboard.readText()).toBe("Your deploys");
    await user.click(c.getByRole("button", { name: "Copy body" }));
    expect(await navigator.clipboard.readText()).toBe("Hello Willy, about your deploys.");
    expect((await c.findAllByText("Copied")).length).toBe(2);
    await user.click(c.getByRole("tab", { name: "LinkedIn note" }));
    await user.click(c.getByRole("button", { name: "Copy" }));
    expect(await navigator.clipboard.readText()).toBe("Hi Willy, a note.");
  });

  test("Edit saves a new version and the stepper shows version 2 of 2", async () => {
    const v1 = draft();
    const v2 = draft({
      seq: 2,
      channels: { ...v1.channels, email: { subject: "Your deploys", body: "Better body." } },
    });
    const { fake, post } = withDrafts(
      slotsOf([slot({ state: "current", current: v1, versions: 1 })]),
      {
        post: () => reply(201, { draft: v2, supersededId: v1.id, unchanged: false }),
        slotsAfter: slotsOf([slot({ state: "current", current: v2, versions: 2 })]),
        versions: () => reply(200, { items: [v2, v1], nextCursor: null }),
      },
    );
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("version 1 of 1")).toBeTruthy();
    await user.click(c.getByRole("button", { name: "Edit" }));
    const body = c.getByRole("textbox", { name: "Email body" });
    await user.clear(body);
    await user.type(body, "Better body.");
    await user.click(c.getByRole("button", { name: "Save draft" }));
    expect(await c.findByText("version 2 of 2")).toBeTruthy();
    expect(c.getByText("Better body.")).toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toEqual({
      param: { companyId: ID },
      json: {
        serviceSlug: "devops",
        roleKind: "technical",
        contactId: WILLY,
        channels: {
          email: { subject: "Your deploys", body: "Better body." },
          linkedinNote: "Hi Willy, a note.",
          linkedinFollowup: "Following up.",
        },
      },
    });
  });

  test("Write on a missing slot preselects the proposed addressee and allows any contact", async () => {
    const written = draft({ contact: { id: BIFF, name: "Biff Loman", roleKinds: ["sales"] } });
    const { fake, post } = withDrafts(slotsOf([slot()]), {
      post: () => reply(201, { draft: written, supersededId: null, unchanged: false }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Write" }));
    const select = c.getByRole("combobox", { name: "Addressee" }) as HTMLSelectElement;
    expect(select.value).toBe(WILLY);
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Willy Loman", "Biff Loman"]);
    await user.selectOptions(select, BIFF);
    await user.type(c.getByRole("textbox", { name: "Email subject" }), "Hi");
    await user.type(c.getByRole("textbox", { name: "Email body" }), "Body");
    await user.type(c.getByRole("textbox", { name: "LinkedIn note" }), "Note");
    await user.type(c.getByRole("textbox", { name: "LinkedIn follow-up" }), "Later");
    await user.click(c.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]?.[0]).toEqual({
      param: { companyId: ID },
      json: {
        serviceSlug: "devops",
        roleKind: "technical",
        contactId: BIFF,
        channels: {
          email: { subject: "Hi", body: "Body" },
          linkedinNote: "Note",
          linkedinFollowup: "Later",
        },
      },
    });
  });

  test("an outdated version lists why", async () => {
    const { fake } = withDrafts(
      slotsOf([
        slot({
          state: "outdated",
          outdated: ["newer_fit", "contact_hidden"],
          current: draft(),
          versions: 1,
        }),
      ]),
    );
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("A newer fit exists.")).toBeTruthy();
    expect(c.getByText("The contact is hidden.")).toBeTruthy();
    expect(c.getByText("Outdated")).toBeTruthy();
  });

  test("written against scrolls to the service's fit card", async () => {
    const scrollIntoView = mock();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const { fake } = withDrafts(
        slotsOf([slot({ state: "current", current: draft(), versions: 1 })]),
      );
      const user = userEvent.setup();
      renderLead(fake);
      const c = await card();
      await user.click(await c.findByRole("button", { name: /written against fit 72 · 18 Nov/ }));
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
      const target = scrollIntoView.mock.contexts[0] as HTMLElement;
      expect(target.id).toBe("fit-devops");
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  test("the stepper reaches older versions", async () => {
    const v1 = draft({
      seq: 1,
      author: { id: crypto.randomUUID(), name: "Linda" },
      via: "web",
      channels: {
        email: { subject: "First subject", body: "First body." },
        linkedinNote: "",
        linkedinFollowup: "",
      },
    });
    const v2 = draft({ seq: 2 });
    const { fake, versions } = withDrafts(
      slotsOf([slot({ state: "current", current: v2, versions: 2 })]),
      {
        versions: () => reply(200, { items: [v2, v1], nextCursor: null }),
      },
    );
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("version 2 of 2")).toBeTruthy();
    expect(c.getByText("Ahmed via Claude Code")).toBeTruthy();
    await waitFor(() =>
      expect((c.getByRole("button", { name: "Older" }) as HTMLButtonElement).disabled).toBe(false),
    );
    await user.click(c.getByRole("button", { name: "Older" }));
    expect(c.getByText("version 1 of 2")).toBeTruthy();
    expect(c.getByText("First subject")).toBeTruthy();
    expect(c.getByText("Linda via web")).toBeTruthy();
    expect((c.getByRole("button", { name: "Older" }) as HTMLButtonElement).disabled).toBe(true);
    expect(versions.mock.calls[0]?.[0]).toEqual({
      param: { companyId: ID },
      query: { service: "devops", role: "technical", limit: "20" },
    });
    await user.click(c.getByRole("button", { name: "Newer" }));
    expect(c.getByText("version 2 of 2")).toBeTruthy();
  });

  test("a missing slot shows the line for an agent", async () => {
    const { fake } = withDrafts(slotsOf([slot()]));
    renderLead(fake);
    const c = await card();
    expect(
      await c.findByText("Draft for loman.example, technical, DevOps, with willy"),
    ).toBeTruthy();
    expect(c.getByRole("button", { name: "Copy line" })).toBeTruthy();
  });

  test("a 413 too_large shows the error under the form", async () => {
    const { fake } = withDrafts(slotsOf([slot()]), {
      post: () => reply(413, { error: "too_large", bytes: 70000 }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Write" }));
    await user.type(c.getByRole("textbox", { name: "Email body" }), "x");
    await user.click(c.getByRole("button", { name: "Save draft" }));
    expect((await c.findByRole("alert")).textContent).toContain("too large");
  });

  test("a refusal's issues show under their fields", async () => {
    const { fake } = withDrafts(slotsOf([slot()]), {
      post: () =>
        reply(400, {
          error: "invalid",
          issues: [{ path: ["channels", "email", "body"], message: "Too long" }],
        }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Write" }));
    await user.type(c.getByRole("textbox", { name: "Email body" }), "x");
    await user.click(c.getByRole("button", { name: "Save draft" }));
    expect(await c.findByText("Too long")).toBeTruthy();
    expect(c.getByRole("textbox", { name: "Email body" }).getAttribute("aria-invalid")).toBe(
      "true",
    );
  });

  test("with no contacts and no slots it says so", async () => {
    const { fake } = withDrafts(slotsOf([]));
    fake.leads[":companyId"].contacts.$get = mock(async () =>
      reply(200, { contacts: [], hidden: [], peopleSearchUrl: null }),
    );
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("No contacts yet")).toBeTruthy();
  });

  test("with contacts but no slots it says no service has a fit", async () => {
    const { fake } = withDrafts(slotsOf([]));
    renderLead(fake);
    const c = await card();
    expect(await c.findByText("No service has a fit yet")).toBeTruthy();
  });

  test("Edit on an older version opens the current version", async () => {
    const v1 = draft({
      seq: 1,
      channels: {
        email: { subject: "Old subject", body: "Old body." },
        linkedinNote: "",
        linkedinFollowup: "",
      },
    });
    const v2 = draft({ seq: 2 });
    const { fake } = withDrafts(slotsOf([slot({ state: "current", current: v2, versions: 2 })]), {
      versions: () => reply(200, { items: [v2, v1], nextCursor: null }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await waitFor(() =>
      expect((c.getByRole("button", { name: "Older" }) as HTMLButtonElement).disabled).toBe(false),
    );
    await user.click(c.getByRole("button", { name: "Older" }));
    await user.click(c.getByRole("button", { name: "Edit" }));
    expect((c.getByRole("textbox", { name: "Email body" }) as HTMLTextAreaElement).value).toBe(
      "Hello Willy, about your deploys.",
    );
  });

  test("the stepper announces the version shown", async () => {
    const v1 = draft({ seq: 1 });
    const v2 = draft({ seq: 2 });
    const { fake } = withDrafts(slotsOf([slot({ state: "current", current: v2, versions: 2 })]), {
      versions: () => reply(200, { items: [v2, v1], nextCursor: null }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    expect((await c.findByText("version 2 of 2")).getAttribute("role")).toBe("status");
    await waitFor(() =>
      expect((c.getByRole("button", { name: "Older" }) as HTMLButtonElement).disabled).toBe(false),
    );
    await user.click(c.getByRole("button", { name: "Older" }));
    expect(c.getByText("version 1 of 2").getAttribute("role")).toBe("status");
  });

  test("a 409 no_contact shows under Addressee", async () => {
    const { fake } = withDrafts(slotsOf([slot()]), {
      post: () => reply(409, { error: "no_contact" }),
    });
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Write" }));
    await user.type(c.getByRole("textbox", { name: "Email body" }), "x");
    await user.click(c.getByRole("button", { name: "Save draft" }));
    expect(await c.findByText("Pick an addressee.")).toBeTruthy();
    expect(c.getByRole("combobox", { name: "Addressee" }).getAttribute("aria-invalid")).toBe(
      "true",
    );
  });

  test("the 64 KB limit is checked as you type, without a request", async () => {
    const { fake, post } = withDrafts(slotsOf([slot()]));
    const user = userEvent.setup();
    renderLead(fake);
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Write" }));
    const body = c.getByRole("textbox", { name: "Email body" });
    await user.click(body);
    await user.paste("x".repeat(70000));
    expect(
      await c.findByText(/The draft is too large \(\d+ bytes, at most 65536\)\./),
    ).toBeTruthy();
    await user.click(c.getByRole("button", { name: "Save draft" }));
    expect(post).not.toHaveBeenCalled();
  });

  test("leaving with an unsaved draft or contact asks first", async () => {
    const { fake } = withDrafts(slotsOf([slot()]));
    const user = userEvent.setup();
    renderLead(fake, "", { leaveLink: true });
    const tryLeave = async () => {
      fireEvent.click(screen.getByText("Leave the lead"));
    };
    const c = await card();
    await user.click(await c.findByRole("button", { name: "Write" }));
    await user.type(c.getByRole("textbox", { name: "Email body" }), "x");
    await tryLeave();
    expect(await screen.findByText("Leave without saving?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stay" }));
    expect(c.getByRole("textbox", { name: "Email body" })).toBeTruthy();
    await user.click(c.getByRole("button", { name: "Cancel" }));
    const contacts = within(await screen.findByRole("region", { name: "Contacts" }));
    await user.click(await contacts.findByRole("button", { name: "Add contact" }));
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Biff");
    await tryLeave();
    expect(await screen.findByText("Leave without saving?")).toBeTruthy();
  });
});
