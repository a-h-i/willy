import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { reply } from "./helpers";
import { contactedLead, fakeLead, file, note, renderLead } from "./lead-fixtures";

const panel = async () => within(await screen.findByRole("region", { name: "Attachments" }));
const page = (items: unknown[], nextCursor: string | null = null, total?: number) => ({
  items,
  nextCursor,
  total,
});
const noLog = [{ items: [], nextCursor: null }];

const scrollIntoView = mock();
const original = Element.prototype.scrollIntoView;
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
});

afterEach(() => {
  Element.prototype.scrollIntoView = original;
  window.matchMedia = originalMatchMedia;
});

describe("the attachments panel", () => {
  test("the header counts the files", async () => {
    renderLead(
      fakeLead([contactedLead()], noLog, [page([file(), file({ filename: "b.png" })], null, 7)]),
    );
    expect(await screen.findByText("7 files")).toBeTruthy();
  });

  test("the header says 1 file for one", async () => {
    renderLead(fakeLead([contactedLead()], noLog, [page([file()])]));
    expect(await screen.findByText("1 file")).toBeTruthy();
  });

  test("an image shows a lazy preview from the content route", async () => {
    const image = file({ filename: "trust-page.png" });
    renderLead(fakeLead([contactedLead()], noLog, [page([image])]));
    const card = await (await panel()).findByRole("link", { name: /trust-page\.png/ });
    const img = card.querySelector("img") as HTMLImageElement;
    expect(img.getAttribute("src")).toEndWith(`/attachments/${image.id}/content`);
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(card.getAttribute("href")).toEndWith(`/attachments/${image.id}/content`);
    expect(card.getAttribute("target")).toBe("_blank");
    expect(card.textContent).toContain("20 Nov");
    expect(card.textContent).toContain("1.2 MiB");
  });

  test("a pdf shows a type tile and opens in a new tab", async () => {
    const pdf = file({
      filename: "checklist.pdf",
      contentType: "application/pdf",
      size: 219_136,
      preview: null,
    });
    renderLead(fakeLead([contactedLead()], noLog, [page([pdf])]));
    const card = await (await panel()).findByRole("link", { name: /checklist\.pdf/ });
    expect(card.querySelector("img")).toBeNull();
    expect(within(card).getByText("PDF")).toBeTruthy();
    expect(card.getAttribute("href")).toEndWith(`/attachments/${pdf.id}/content`);
    expect(card.getAttribute("target")).toBe("_blank");
    expect(card.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("a zip links with download=1", async () => {
    const zip = file({
      filename: "export.zip",
      contentType: "application/zip",
      preview: null,
      inline: false,
    });
    renderLead(fakeLead([contactedLead()], noLog, [page([zip])]));
    const card = await (await panel()).findByRole("link", { name: /export\.zip/ });
    expect(card.getAttribute("href")).toEndWith(`/attachments/${zip.id}/content?download=1`);
    expect(card.getAttribute("target")).toBeNull();
    expect(card.getAttribute("rel")).toBe("noopener noreferrer");
    expect(within(card).getByText("ZIP")).toBeTruthy();
  });

  test("a long name is cut and kept in the title", async () => {
    const name = `${"quarterly-".repeat(12)}report.png`;
    renderLead(fakeLead([contactedLead()], noLog, [page([file({ filename: name })])]));
    const card = await (await panel()).findByRole("link", { name: /report\.png/ });
    const label = within(card).getByText(name);
    expect(label.getAttribute("title")).toBe(name);
  });

  test("using a file pill in an entry focuses its card", async () => {
    const attachment = file({ filename: "trust-page.png" });
    const other = file({ filename: "other.png" });
    renderLead(
      fakeLead(
        [contactedLead()],
        [page([note({ attachments: [attachment] })])],
        [page([other, attachment])],
      ),
    );
    const user = userEvent.setup();
    const entries = within(await screen.findByRole("region", { name: "Entries" }));
    await user.click(await entries.findByRole("link", { name: /trust-page\.png/ }));
    const card = await (await panel()).findByRole("link", { name: /^trust-page\.png/ });
    await waitFor(() => expect(document.activeElement).toBe(card));
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" });
  });

  test("the card scrolls without animation under reduced motion", async () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const attachment = file({ filename: "trust-page.png" });
    renderLead(
      fakeLead(
        [contactedLead()],
        [page([note({ attachments: [attachment] })])],
        [page([attachment])],
      ),
    );
    const user = userEvent.setup();
    const entries = within(await screen.findByRole("region", { name: "Entries" }));
    await user.click(await entries.findByRole("link", { name: /trust-page\.png/ }));
    await waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "nearest" }),
    );
  });

  test("a file pill for a card on a later page loads that page and focuses the card", async () => {
    const attachment = file({ filename: "old-contract.png" });
    renderLead(
      fakeLead(
        [contactedLead()],
        [page([note({ attachments: [attachment] })])],
        [page([file({ filename: "new.png" })], "next", 2), page([attachment], null, 2)],
      ),
    );
    const user = userEvent.setup();
    const entries = within(await screen.findByRole("region", { name: "Entries" }));
    await user.click(await entries.findByRole("link", { name: /old-contract\.png/ }));
    const card = await (await panel()).findByRole("link", { name: /^old-contract\.png/ });
    await waitFor(() => expect(document.activeElement).toBe(card));
  });

  test("Load more shows the next page", async () => {
    renderLead(
      fakeLead([contactedLead()], noLog, [
        page([file({ filename: "first.png" })], "next", 2),
        page([file({ filename: "second.png" })], null, 2),
      ]),
    );
    const user = userEvent.setup();
    const files = await panel();
    await files.findByRole("link", { name: /first\.png/ });
    await user.click(files.getByRole("button", { name: "Load more" }));
    expect(await files.findByRole("link", { name: /second\.png/ })).toBeTruthy();
    expect(files.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  test("no files shows the empty line", async () => {
    renderLead(fakeLead([contactedLead()]));
    expect(await (await panel()).findByText("Files you attach to entries show here.")).toBeTruthy();
    expect(screen.getByText("0 files")).toBeTruthy();
  });

  test("an svg never gets an img: it shows a tile and downloads", async () => {
    const svg = file({
      filename: "logo.svg",
      contentType: "image/svg+xml",
      preview: null,
      inline: false,
    });
    renderLead(fakeLead([contactedLead()], noLog, [page([svg])]));
    const card = await (await panel()).findByRole("link", { name: /logo\.svg/ });
    expect(card.querySelector("img")).toBeNull();
    expect(card.getAttribute("href")).toEndWith("?download=1");
  });

  test("the type tiles are named Text, Audio, Video and the extension up to five letters", async () => {
    const plain = (filename: string, contentType: string) =>
      file({ filename, contentType, preview: null, inline: contentType !== "application/x-foo" });
    renderLead(
      fakeLead([contactedLead()], noLog, [
        page([
          plain("notes.txt", "text/plain"),
          plain("call.mp3", "audio/mpeg"),
          plain("demo.mp4", "video/mp4"),
          plain("a.abcde", "application/x-foo"),
          plain("b.abcdef", "application/x-foo"),
          plain("noextension", "application/x-foo"),
        ]),
      ]),
    );
    const files = await panel();
    const tile = async (name: RegExp) =>
      (await files.findByRole("link", { name })).querySelector("[aria-hidden]")?.textContent;
    expect(await tile(/notes\.txt/)).toBe("Text");
    expect(await tile(/call\.mp3/)).toBe("Audio");
    expect(await tile(/demo\.mp4/)).toBe("Video");
    expect(await tile(/a\.abcde/)).toBe("ABCDE");
    expect(await tile(/b\.abcdef/)).toBe("File");
    expect(await tile(/noextension/)).toBe("File");
  });

  test("the card's name leaves out the type tile", async () => {
    const pdf = file({ filename: "checklist.pdf", contentType: "application/pdf", preview: null });
    renderLead(fakeLead([contactedLead()], noLog, [page([pdf])]));
    expect(await (await panel()).findByRole("link", { name: /^checklist\.pdf/ })).toBeTruthy();
  });

  test("a failed list shows an error line and no count", async () => {
    const fake = fakeLead([contactedLead()]);
    fake.leads[":companyId"].attachments.$get = mock(async () => reply(500, {}));
    renderLead(fake);
    expect(await (await panel()).findByText("Could not load the attachments.")).toBeTruthy();
    expect(screen.queryByText(/\d+ files?$/)).toBeNull();
  });

  test("no count shows while the list loads", async () => {
    const fake = fakeLead([contactedLead()]);
    fake.leads[":companyId"].attachments.$get = mock(() => new Promise<never>(() => {}));
    renderLead(fake);
    await panel();
    expect(screen.queryByText(/\d+ files?$/)).toBeNull();
  });

  test("a failing later page stops the search after one try", async () => {
    const attachment = file({ filename: "old-contract.png" });
    const fake = fakeLead(
      [contactedLead()],
      [page([note({ attachments: [attachment] })])],
      [page([file({ filename: "new.png" })], "next", 2)],
    );
    const get = fake.leads[":companyId"].attachments.$get;
    const calls = mock(async (request?: unknown) => {
      const query = (request as { query?: { cursor?: string } } | undefined)?.query;
      return query?.cursor ? reply(500, {}) : get(request);
    });
    fake.leads[":companyId"].attachments.$get = calls;
    renderLead(fake);
    const user = userEvent.setup();
    const entries = within(await screen.findByRole("region", { name: "Entries" }));
    await user.click(await entries.findByRole("link", { name: /old-contract\.png/ }));
    await waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(calls).toHaveBeenCalledTimes(2);
  });

  test("the card keeps focus once: a later page does not steal it back", async () => {
    const attachment = file({ filename: "trust-page.png" });
    renderLead(
      fakeLead(
        [contactedLead()],
        [page([note({ attachments: [attachment] })])],
        [page([attachment], "next", 2), page([file({ filename: "later.png" })], null, 2)],
      ),
    );
    const user = userEvent.setup();
    const entries = within(await screen.findByRole("region", { name: "Entries" }));
    await user.click(await entries.findByRole("link", { name: /trust-page\.png/ }));
    const files = await panel();
    const card = await files.findByRole("link", { name: /^trust-page\.png/ });
    await waitFor(() => expect(document.activeElement).toBe(card));
    await user.click(files.getByRole("button", { name: "Load more" }));
    await files.findByRole("link", { name: /later\.png/ });
    expect(document.activeElement).not.toBe(card);
  });

  test("a card on a later page is found with one request per page", async () => {
    const attachment = file({ filename: "old-contract.png" });
    const fake = fakeLead(
      [contactedLead()],
      [page([note({ attachments: [attachment] })])],
      [page([file({ filename: "new.png" })], "next", 2), page([attachment], null, 2)],
    );
    renderLead(fake);
    const user = userEvent.setup();
    const entries = within(await screen.findByRole("region", { name: "Entries" }));
    await user.click(await entries.findByRole("link", { name: /old-contract\.png/ }));
    await (await panel()).findByRole("link", { name: /^old-contract\.png/ });
    expect(fake.leads[":companyId"].attachments.$get).toHaveBeenCalledTimes(2);
  });

  test("a slow later page is asked for once while the panel re-renders", async () => {
    const attachment = file({ filename: "old-contract.png" });
    const fake = fakeLead(
      [contactedLead()],
      [page([note({ attachments: [attachment] })])],
      [page([file({ filename: "new.png" })], "next", 2), page([attachment], null, 2)],
    );
    const get = fake.leads[":companyId"].attachments.$get;
    const calls = mock(async (request?: unknown) => {
      const query = (request as { query?: { cursor?: string } } | undefined)?.query;
      if (query?.cursor) await new Promise((resolve) => setTimeout(resolve, 100));
      return get(request);
    });
    fake.leads[":companyId"].attachments.$get = calls;
    renderLead(fake);
    const user = userEvent.setup();
    const entries = within(await screen.findByRole("region", { name: "Entries" }));
    await user.click(await entries.findByRole("link", { name: /old-contract\.png/ }));
    await (await panel()).findByRole("link", { name: /^old-contract\.png/ });
    expect(calls).toHaveBeenCalledTimes(2);
  });

  test("the panel stops listening for file pills once it is gone", async () => {
    const removed: string[] = [];
    const remove = window.removeEventListener;
    window.removeEventListener = ((type: string, ...rest: never[]) => {
      removed.push(type);
      return (remove as (...a: unknown[]) => void)(type, ...rest);
    }) as typeof window.removeEventListener;
    try {
      const view = renderLead(fakeLead([contactedLead()]));
      await panel();
      view.unmount();
    } finally {
      window.removeEventListener = remove;
    }
    expect(removed).toContain("willy:lead-file");
  });
});
