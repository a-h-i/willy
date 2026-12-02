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
      within(article as HTMLElement).getByRole("link", { name: "trust-page.png · 1.2 MB" }),
    ).toBeTruthy();
    expect(
      within(article as HTMLElement).getByRole("link", { name: "checklist.pdf · 214 KB" }),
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
      await panel.findByText("No entries yet. Every sale starts with a first note."),
    ).toBeTruthy();
    expect(panel.getByText("Write one in the bar below, or drop files on it.")).toBeTruthy();
    expect(panel.getAllByRole("article")).toHaveLength(1);
  });

  test("the empty state is gone once there is an entry", async () => {
    renderLead(fakeLead([contactedLead()], [page([note()])]));
    const panel = await log();
    await panel.findByRole("article");
    expect(panel.queryByText(/No entries yet/)).toBeNull();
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
      await (await log()).findByRole("button", { name: /^Delete entry by Linda Loman/ }),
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
    await user.click(await (await log()).findByRole("button", { name: /^Delete entry by/ }));
    expect(await screen.findByText("This cannot be undone.")).toBeTruthy();
  });

  test("confirming deletes the entry and refetches, focus moves to the next entry", async () => {
    const first = note({ text: "First" });
    const second = note({ text: "Second" });
    const fake = fakeLead([contactedLead()], [page([first, second]), page([second])]);
    renderLead(fake);
    const user = userEvent.setup();
    const panel = await log();
    const [firstDelete] = await panel.findAllByRole("button", { name: /^Delete entry by/ });
    await user.click(firstDelete as HTMLElement);
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete entry" }),
    );

    expect(fake.leads[":companyId"].entries[":entryId"].$delete).toHaveBeenCalledWith({
      param: { companyId: ID, entryId: first.entry.id },
    });
    await waitFor(() => expect(panel.queryByText("First")).toBeNull());
    expect(panel.getByText("Second")).toBeTruthy();
    const remaining = panel.getByRole("button", { name: /^Delete entry by/ });
    await waitFor(() => expect(document.activeElement).toBe(remaining));
  });

  test("deleting the last entry puts focus on the list", async () => {
    const only = note();
    renderLead(fakeLead([contactedLead()], [page([only]), page([])]));
    const user = userEvent.setup();
    const panel = await log();
    await user.click(await panel.findByRole("button", { name: /^Delete entry by/ }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete entry" }),
    );
    await waitFor(() => expect(panel.queryByRole("article")).toBeNull());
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
    await user.click(await panel.findByRole("button", { name: /^Delete entry by/ }));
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
