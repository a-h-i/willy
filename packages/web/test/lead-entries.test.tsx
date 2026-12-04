import { describe, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { reply } from "./helpers";
import { contactedLead, fakeLead, file, ID, note, renderLead, status } from "./lead-fixtures";

const log = async () => within(await screen.findByRole("region", { name: "Entries" }));
const page = (items: unknown[], nextCursor: string | null = null) => ({ items, nextCursor });

describe("the entry log", () => {
  test("user entries and status lines show newest first", async () => {
    const items = [
      note({ text: "Newest note", createdAt: "2026-11-22T10:00:00.000Z" }),
      status({ to: "contacted", actor: "user", at: "2026-11-21T10:00:00.000Z" }),
      note({ text: "Oldest note", createdAt: "2026-11-20T10:00:00.000Z" }),
    ];
    renderLead(fakeLead([contactedLead()], [page(items)]));
    const articles = await (await log()).findAllByRole("article");
    expect(articles.map((a) => a.textContent)).toEqual([
      expect.stringContaining("Newest note"),
      expect.stringContaining("status: contacted"),
      expect.stringContaining("Oldest note"),
    ]);
  });

  test("an entry shows its author, time, text with line breaks and its files with sizes", async () => {
    const entry = note({
      text: "First line\nSecond line",
      author: { id: crypto.randomUUID(), name: "Linda Loman" },
      createdAt: "2026-12-01T10:42:00.000Z",
      attachments: [
        file({ filename: "trust-page.png", size: 1_258_291 }),
        file({ filename: "checklist.pdf", size: 219_136 }),
      ],
    });
    renderLead(fakeLead([contactedLead()], [page([entry])]));
    const [article] = await (await log()).findAllByRole("article");
    const text = within(article as HTMLElement).getByText(/First line/);
    expect(text.textContent).toBe("First line\nSecond line");
    expect(article?.textContent).toMatch(/Linda Loman · 1 Dec, 10:42/);
    expect(article?.textContent).toContain("LL");
    expect(
      within(article as HTMLElement).getByRole("link", { name: "trust-page.png · 1.2 MiB" }),
    ).toBeTruthy();
    expect(
      within(article as HTMLElement).getByRole("link", { name: "checklist.pdf · 214 KiB" }),
    ).toBeTruthy();
  });

  test("a file pill tells the page which file was used", async () => {
    const attachment = file();
    renderLead(fakeLead([contactedLead()], [page([note({ attachments: [attachment] })])]));
    const heard: string[] = [];
    const listener = (e: Event) => heard.push((e as CustomEvent<{ id: string }>).detail.id);
    window.addEventListener("willy:lead-file", listener);
    try {
      const user = userEvent.setup();
      await user.click(await (await log()).findByRole("link", { name: /trust-page\.png/ }));
    } finally {
      window.removeEventListener("willy:lead-file", listener);
    }
    expect(heard).toEqual([attachment.id]);
  });

  test("a file pill does not follow its fragment link", async () => {
    renderLead(fakeLead([contactedLead()], [page([note({ attachments: [file()] })])]));
    const pill = await (await log()).findByRole("link", { name: /trust-page\.png/ });
    expect(fireEvent.click(pill)).toBe(false);
  });

  test("the empty state shows while there are no user entries and the status lines stay", async () => {
    renderLead(fakeLead([contactedLead()], [page([status({ to: "ready" })])]));
    const panel = await log();
    expect(
      await panel.findByText("No notes yet. Every sale starts with a first note."),
    ).toBeTruthy();
    expect(panel.queryByText(/No entries yet/)).toBeNull();
    expect(panel.getByText("Write one in the bar below, or drop files on it.")).toBeTruthy();
    expect(panel.getAllByRole("article")).toHaveLength(1);
  });

  test("a log with nothing in it says there are no entries yet", async () => {
    renderLead(fakeLead([contactedLead()], [page([])]));
    const panel = await log();
    expect(
      await panel.findByText("No entries yet. Every sale starts with a first note."),
    ).toBeTruthy();
  });

  test("the empty state is gone once there is an entry", async () => {
    renderLead(fakeLead([contactedLead()], [page([note()])]));
    const panel = await log();
    await panel.findByRole("article");
    expect(panel.queryByText(/No entries yet/)).toBeNull();
  });

  test("Delete names the start of the entry so same-minute entries differ", async () => {
    const at = "2026-12-02T12:40:10.000Z";
    const author = { id: crypto.randomUUID(), name: "Walker One" };
    const items = [
      note({
        text: "Half-written note about the hosting move that goes on",
        author,
        createdAt: at,
      }),
      note({ text: "Short one", author, createdAt: at }),
      note({ text: "", author, createdAt: at, attachments: [file({ filename: "quote.pdf" })] }),
    ];
    renderLead(fakeLead([contactedLead()], [page(items)]));
    const names = (await (await log()).findAllByRole("button", { name: /^Delete entry/ })).map(
      (b) => b.getAttribute("aria-label"),
    );
    const when = /by Walker One, 2 Dec, 12:40:10$/;
    expect(names).toHaveLength(3);
    expect(names[0]).toMatch(/^Delete entry \u2068“Half-written note about the ho…”\u2069 /);
    expect(names[1]).toMatch(/^Delete entry \u2068“Short one”\u2069 /);
    expect(names[2]).toMatch(/^Delete entry \u2068“quote\.pdf”\u2069 /);
    for (const name of names) expect(name).toMatch(when);
  });

  test("Delete names differ for identical text a few seconds apart, and never split a character", async () => {
    const author = { id: crypto.randomUUID(), name: "Walker One" };
    const text = `${"a".repeat(29)}😀 and more`;
    const items = [
      note({ text, author, createdAt: "2026-12-02T12:40:10.000Z" }),
      note({ text, author, createdAt: "2026-12-02T12:40:45.000Z" }),
    ];
    renderLead(fakeLead([contactedLead()], [page(items)]));
    const names = (await (await log()).findAllByRole("button", { name: /^Delete entry/ })).map(
      (b) => b.getAttribute("aria-label") ?? "",
    );
    expect(new Set(names).size).toBe(2);
    expect(names[0]).toContain(`${"a".repeat(29)}😀…`);
  });

  test("a status line has no Delete", async () => {
    renderLead(fakeLead([contactedLead()], [page([status()])]));
    const panel = await log();
    await panel.findByRole("article");
    expect(panel.queryByRole("button", { name: /Delete/ })).toBeNull();
  });

  test("Delete asks first and names the files that go with it", async () => {
    const fake = fakeLead(
      [contactedLead()],
      [page([note({ attachments: [file(), file({ filename: "b.pdf" })] })])],
    );
    renderLead(fake);
    const user = userEvent.setup();
    await user.click(
      await (await log()).findByRole("button", { name: /^Delete entry .* by Linda Loman/ }),
    );

    const dialog = await screen.findByRole("dialog", { name: "Delete this entry?" });
    expect(
      within(dialog).getByText("Its 2 files are deleted too. This cannot be undone."),
    ).toBeTruthy();
    expect(fake.leads[":companyId"].entries[":entryId"].$delete).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fake.leads[":companyId"].entries[":entryId"].$delete).not.toHaveBeenCalled();
  });

  test("an entry without files says only that it cannot be undone", async () => {
    renderLead(fakeLead([contactedLead()], [page([note()])]));
    const user = userEvent.setup();
    await user.click(await (await log()).findByRole("button", { name: /^Delete entry .* by/ }));
    expect(await screen.findByText("This cannot be undone.")).toBeTruthy();
  });

  test("confirming deletes the entry and refetches, focus moves to the next entry", async () => {
    const first = note({ text: "First" });
    const second = note({ text: "Second" });
    const fake = fakeLead([contactedLead()], [page([first, second]), page([second])]);
    renderLead(fake);
    const user = userEvent.setup();
    const panel = await log();
    const [firstDelete] = await panel.findAllByRole("button", { name: /^Delete entry .* by/ });
    await user.click(firstDelete as HTMLElement);
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete entry" }),
    );

    expect(fake.leads[":companyId"].entries[":entryId"].$delete).toHaveBeenCalledWith({
      param: { companyId: ID, entryId: first.entry.id },
    });
    await waitFor(() => expect(panel.queryByText("First")?.textContent).toBeUndefined());
    expect(panel.getByText("Second")).toBeTruthy();
    const remaining = panel.getByRole("button", { name: /^Delete entry .* by/ });
    await waitFor(() => expect(document.activeElement).toBe(remaining));
  });

  test("deleting the last entry puts focus on the list", async () => {
    const only = note();
    renderLead(fakeLead([contactedLead()], [page([only]), page([])]));
    const user = userEvent.setup();
    const panel = await log();
    await user.click(await panel.findByRole("button", { name: /^Delete entry .* by/ }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete entry" }),
    );
    await waitFor(() => expect(panel.queryByRole("article")?.textContent).toBeUndefined());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("region", { name: "Entries" })),
    );
  });

  test("a failed delete says so and keeps the entry", async () => {
    const fake = fakeLead([contactedLead()], [page([note({ text: "Keep me" })])]);
    fake.leads[":companyId"].entries[":entryId"].$delete.mockImplementation(async () => reply(500));
    renderLead(fake);
    const user = userEvent.setup();
    const panel = await log();
    await user.click(await panel.findByRole("button", { name: /^Delete entry .* by/ }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete entry" }),
    );
    expect(await screen.findByText("Could not delete the entry.")).toBeTruthy();
    expect(panel.getByText("Keep me")).toBeTruthy();
  });

  test("Load more shows the next page", async () => {
    const fake = fakeLead(
      [contactedLead()],
      [
        { items: [note({ text: "Newer" })], nextCursor: "c1", entryCount: 2 },
        { items: [note({ text: "Older" })], nextCursor: null, entryCount: 2 },
      ],
    );
    renderLead(fake);
    const user = userEvent.setup();
    const panel = await log();
    await user.click(await panel.findByRole("button", { name: "Load more" }));
    expect(await panel.findByText("Older")).toBeTruthy();
    expect(panel.getByText("Newer")).toBeTruthy();
    expect(panel.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(fake.leads[":companyId"].log.$get).toHaveBeenLastCalledWith({
      param: { companyId: ID },
      query: { cursor: "c1" },
    });
  });

  test("a failed load says so", async () => {
    const fake = fakeLead([contactedLead()]);
    fake.leads[":companyId"].log.$get.mockImplementation(async () => reply(500));
    renderLead(fake);
    expect(await (await log()).findByText("Could not load the entries.")).toBeTruthy();
  });
});
