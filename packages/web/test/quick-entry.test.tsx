import { describe, expect, mock, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MAX_ATTACHMENT_BYTES } from "@willy/shared";
import { notifyUnauthorized } from "../src/api";
import { AuthGate } from "../src/auth/auth-gate";
import { QuickEntry } from "../src/lead/quick-entry";
import { type Uploader, UploaderProvider } from "../src/lead/upload";
import { authStatus, renderWithClient, reply, TEST_USER, withAuth } from "./helpers";
import { contactedLead, fakeLead, ID, note, renderLead } from "./lead-fixtures";

const png = (name = "trust-page.png", size = 1_258_291) => {
  const f = new File(["x"], name, { type: "image/png" });
  Object.defineProperty(f, "size", { value: size });
  return f;
};

const instant: Uploader = async (_url, _file, onProgress) => onProgress(1);

/** An uploader whose uploads finish only when `finish` is called. */
function gated() {
  const waiting: {
    url: string;
    resolve: () => void;
    reject: () => void;
    progress: (n: number) => void;
    signal: AbortSignal;
  }[] = [];
  const uploader: Uploader = (url, _file, progress, signal) =>
    new Promise<void>((resolve, reject) => {
      waiting.push({ url, resolve, reject: () => reject(new Error("boom")), progress, signal });
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  return { uploader, waiting };
}

const open = async (uploader: Uploader = instant, fake = fakeLead([contactedLead()])) => {
  renderLead(fake, "", { uploader });
  await screen.findByRole("region", { name: "Entries" });
  const bar = screen.getByRole("form", { name: "Add an entry" });
  return { fake, bar: within(bar), form: bar };
};
const pick = (form: HTMLElement, ...files: File[]) => {
  const input = form.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error("no file input");
  return act(async () => {
    fireEvent.change(input, { target: { files } });
  });
};
const issuedId = async (fake: ReturnType<typeof fakeLead>, n = 0): Promise<string> => {
  const res = await lead(fake).attachments.$post.mock.results[n]?.value;
  const body = (await (res as { json: () => Promise<unknown> }).json()) as { id: string };
  return body.id;
};
let release = () => {};
/** A fake whose entry POST answers only when `release` is called. */
function holdEntry() {
  const fake = fakeLead([contactedLead()]);
  fake.leads[":companyId"].entries.$post.mockImplementation(
    (_request?: unknown) =>
      new Promise((resolve) => {
        release = () => resolve(reply(201, {}) as never);
      }),
  );
  return fake;
}
const lead = (fake: ReturnType<typeof fakeLead>) => fake.leads[":companyId"];

describe("the quick-entry bar", () => {
  test("typing a note and pressing Enter posts it and clears the field", async () => {
    const { fake, bar } = await open();
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Called the CTO{Enter}");
    await waitFor(() => expect(lead(fake).entries.$post).toHaveBeenCalledTimes(1));
    expect(lead(fake).entries.$post.mock.calls[0]?.[0]).toEqual({
      param: { companyId: ID },
      json: { text: "Called the CTO", attachmentIds: [] },
    });
    await waitFor(() =>
      expect((bar.getByRole("textbox", { name: "Note" }) as HTMLTextAreaElement).value).toBe(""),
    );
  });

  test("the log refreshes after an entry is added", async () => {
    const { fake, bar } = await open();
    const user = userEvent.setup();
    const before = lead(fake).log.$get.mock.calls.length;
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Hello{Enter}");
    await waitFor(() => expect(lead(fake).log.$get.mock.calls.length).toBeGreaterThan(before));
  });

  test("Shift+Enter adds a line and posts nothing", async () => {
    const { fake, bar } = await open();
    const user = userEvent.setup();
    const field = bar.getByRole("textbox", { name: "Note" }) as HTMLTextAreaElement;
    await user.type(field, "one{Shift>}{Enter}{/Shift}two");
    expect(field.value).toBe("one\ntwo");
    expect(lead(fake).entries.$post).not.toHaveBeenCalled();
  });

  test("Add entry is disabled with nothing to add", async () => {
    const { bar } = await open();
    const user = userEvent.setup();
    const add = bar.getByRole("button", { name: "Add entry" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await user.type(bar.getByRole("textbox", { name: "Note" }), "   ");
    expect(add.disabled).toBe(true);
    await user.type(bar.getByRole("textbox", { name: "Note" }), "x");
    expect(add.disabled).toBe(false);
  });

  test("choosing a file asks for an upload URL and uploads it, showing progress", async () => {
    const { uploader, waiting } = gated();
    const { fake, bar, form } = await open(uploader);
    await pick(form, png());
    await waitFor(() => expect(waiting).toHaveLength(1));
    expect(lead(fake).attachments.$post.mock.calls[0]?.[0]).toEqual({
      param: { companyId: ID },
      json: { filename: "trust-page.png", contentType: "image/png", size: 1_258_291 },
    });
    expect(waiting[0]?.url).toMatch(/^https:\/\/store\.example\/put\//);
    expect(bar.getByText("trust-page.png")).toBeTruthy();
    expect(bar.getByText("1.2 MiB")).toBeTruthy();
    act(() => waiting[0]?.progress(0.4));
    const progress = bar.getByRole("progressbar", { name: "Uploading trust-page.png" });
    expect(progress.getAttribute("value")).toBe("0.4");
    expect(bar.getByRole("status").textContent).toContain("Uploading trust-page.png");
    await act(async () => waiting[0]?.resolve());
    await waitFor(() =>
      expect(bar.getByRole("status").textContent).toContain("trust-page.png uploaded"),
    );
    expect(bar.queryByRole("progressbar")).toBeNull();
  });

  test("a file over 50 MiB is refused before any request and says so", async () => {
    const { fake, bar, form } = await open();
    await pick(form, png("big.mov", MAX_ATTACHMENT_BYTES + 1));
    expect(bar.getByText("Over 50 MiB")).toBeTruthy();
    expect(bar.getByText("50 MiB")).toBeTruthy();
    expect(lead(fake).attachments.$post).not.toHaveBeenCalled();
    expect(bar.getByRole("status").textContent).toContain("big.mov: Over 50 MiB");
    expect((bar.getByRole("button", { name: "Add entry" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  test("an empty file is refused", async () => {
    const { fake, bar, form } = await open();
    await pick(form, png("nothing.txt", 0));
    expect(bar.getByText("Empty file")).toBeTruthy();
    expect(lead(fake).attachments.$post).not.toHaveBeenCalled();
  });

  test("a 21st file is refused", async () => {
    const { fake, bar, form } = await open();
    await pick(form, ...Array.from({ length: 21 }, (_, i) => png(`f${i}.png`, 10)));
    await waitFor(() => expect(lead(fake).attachments.$post).toHaveBeenCalledTimes(20));
    expect(bar.getByText("At most 20 files per entry")).toBeTruthy();
  });

  test("Add entry waits until uploads finish, then posts the note with the attachment ids", async () => {
    const { uploader, waiting } = gated();
    const { fake, bar, form } = await open(uploader);
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Sent the audit");
    await pick(form, png());
    await waitFor(() => expect(waiting).toHaveLength(1));
    const add = bar.getByRole("button", { name: "Add entry" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await act(async () => waiting[0]?.resolve());
    await waitFor(() => expect(add.disabled).toBe(false));
    const id = await issuedId(fake);
    await user.click(add);
    await waitFor(() => expect(lead(fake).entries.$post).toHaveBeenCalledTimes(1));
    expect(lead(fake).entries.$post.mock.calls[0]?.[0]).toEqual({
      param: { companyId: ID },
      json: { text: "Sent the audit", attachmentIds: [id] },
    });
    await waitFor(() => expect(bar.queryByText("trust-page.png")?.textContent).toBeUndefined());
  });

  test("a failed upload offers Try again and blocks adding until removed or retried", async () => {
    const { uploader, waiting } = gated();
    const { fake, bar, form } = await open(uploader);
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Note");
    await pick(form, png());
    await waitFor(() => expect(waiting).toHaveLength(1));
    await act(async () => waiting[0]?.reject());
    expect(await bar.findByText("Upload failed")).toBeTruthy();
    expect(bar.getByRole("status").textContent).toContain("trust-page.png: Upload failed");
    const add = bar.getByRole("button", { name: "Add entry" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await user.click(bar.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(waiting).toHaveLength(2));
    expect(lead(fake).attachments.$post).toHaveBeenCalledTimes(1 + 1);
    await act(async () => waiting[1]?.resolve());
    await waitFor(() => expect(add.disabled).toBe(false));
    await act(async () => {});
  });

  test("removing a failed upload unblocks adding", async () => {
    const { uploader, waiting } = gated();
    const { bar, form } = await open(uploader);
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Note");
    await pick(form, png());
    await waitFor(() => expect(waiting).toHaveLength(1));
    await act(async () => waiting[0]?.reject());
    await user.click(await bar.findByRole("button", { name: "Remove trust-page.png" }));
    expect((bar.getByRole("button", { name: "Add entry" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  test("removing an uploaded file deletes the pending upload", async () => {
    const { fake, bar, form } = await open();
    const user = userEvent.setup();
    await pick(form, png());
    await waitFor(() => expect(bar.getByRole("status").textContent).toContain("uploaded"));
    await user.click(bar.getByRole("button", { name: "Remove trust-page.png" }));
    await waitFor(() => expect(lead(fake).attachments[":id"].$delete).toHaveBeenCalledTimes(1));
    expect(lead(fake).attachments[":id"].$delete.mock.calls[0]?.[0]).toEqual({
      param: { companyId: ID, id: await issuedId(fake) },
    });
    expect(bar.queryByText("trust-page.png")).toBeNull();
  });

  test("removing a file while it uploads aborts it and discards the upload", async () => {
    const { uploader, waiting } = gated();
    const { fake, bar, form } = await open(uploader);
    const user = userEvent.setup();
    await pick(form, png());
    await waitFor(() => expect(waiting).toHaveLength(1));
    await user.click(bar.getByRole("button", { name: "Remove trust-page.png" }));
    expect(waiting[0]?.signal.aborted).toBe(true);
    await waitFor(() => expect(lead(fake).attachments[":id"].$delete).toHaveBeenCalledTimes(1));
    expect(bar.queryByText("trust-page.png")).toBeNull();
    expect(bar.queryByText("Upload failed")).toBeNull();
  });

  test("dropping files on the entries panel adds them to the bar", async () => {
    const { fake, bar } = await open();
    const panel = screen.getByRole("region", { name: "Entries" });
    await act(async () => {
      fireEvent.dragOver(panel, { dataTransfer: { types: ["Files"], files: [png()] } });
    });
    await act(async () => {
      fireEvent.drop(panel, {
        dataTransfer: { types: ["Files"], files: [png("dropped.png", 20)] },
      });
    });
    await waitFor(() => expect(lead(fake).attachments.$post).toHaveBeenCalledTimes(1));
    expect(bar.getByText("dropped.png")).toBeTruthy();
  });

  test("the panel announces that files can be dropped while they are dragged over it", async () => {
    await open();
    const panel = screen.getByRole("region", { name: "Entries" });
    await act(async () => {
      fireEvent.dragEnter(panel, { dataTransfer: { types: ["Files"] } });
    });
    expect(screen.getByText("Drop files to attach them")).toBeTruthy();
    await act(async () => {
      fireEvent.dragLeave(panel, { dataTransfer: { types: ["Files"] } });
    });
    expect(screen.queryByText("Drop files to attach them")).toBeNull();
  });

  test("a refused entry keeps the text and files and shows why", async () => {
    const fake = fakeLead([contactedLead()]);
    lead(fake).entries.$post.mockImplementation(async () =>
      reply(409, { error: "upload_incomplete" }),
    );
    const { bar, form } = await open(instant, fake);
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Keep me");
    await pick(form, png());
    await waitFor(() => expect(bar.getByRole("status").textContent).toContain("uploaded"));
    await user.click(bar.getByRole("button", { name: "Add entry" }));
    expect((await bar.findByRole("alert")).textContent).toContain("has not finished uploading");
    expect((bar.getByRole("textbox", { name: "Note" }) as HTMLTextAreaElement).value).toBe(
      "Keep me",
    );
    expect(bar.getByText("trust-page.png")).toBeTruthy();
  });

  test("a text-only entry is kept when the API cannot be reached", async () => {
    const fake = fakeLead([contactedLead()]);
    lead(fake).entries.$post.mockImplementation(async () => {
      throw new Error("network");
    });
    const { bar } = await open(instant, fake);
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Keep me{Enter}");
    expect((await bar.findByRole("alert")).textContent).toContain("Could not add the entry");
    expect((bar.getByRole("textbox", { name: "Note" }) as HTMLTextAreaElement).value).toBe(
      "Keep me",
    );
  });

  test("an upload URL the store cannot give shows Upload failed", async () => {
    const fake = fakeLead([contactedLead()]);
    lead(fake).attachments.$post.mockImplementation(async () =>
      reply(503, { error: "storage_unavailable" }),
    );
    const { bar, form } = await open(instant, fake);
    await pick(form, png());
    expect(await bar.findByText("Upload failed")).toBeTruthy();
  });

  test("without storage there is no attach button and drops are ignored", async () => {
    const fake = fakeLead([contactedLead()], [{ items: [note()], nextCursor: null }]);
    renderLead(fake, "", { attachments: false });
    const form = await screen.findByRole("form", { name: "Add an entry" });
    expect(within(form).queryByRole("button", { name: "Attach files" })).toBeNull();
    expect(within(form).getByPlaceholderText("Take a note")).toBeTruthy();
    const panel = screen.getByRole("region", { name: "Entries" });
    await act(async () => {
      fireEvent.drop(panel, { dataTransfer: { types: ["Files"], files: [png()] } });
    });
    expect(lead(fake).attachments.$post).not.toHaveBeenCalled();
  });

  test("the attach button opens the file picker from the keyboard", async () => {
    const { bar, form } = await open();
    const input = form.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
    const clicked = mock(() => {});
    input.addEventListener("click", clicked);
    const user = userEvent.setup();
    bar.getByRole("button", { name: "Attach files" }).focus();
    await user.keyboard("{Enter}");
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  test("focus returns to the note field after an entry is added with the button", async () => {
    const { bar } = await open();
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Hello");
    await user.click(bar.getByRole("button", { name: "Add entry" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(bar.getByRole("textbox", { name: "Note" })),
    );
  });

  test("the note and a finished file survive a session lock and post after signing back in", async () => {
    const fake = fakeLead([contactedLead()]);
    const state = { status: authStatus() };
    const auth = {
      status: { $get: mock(async () => reply(200, state.status)) },
      login: { $post: mock(async () => reply(200, TEST_USER)) },
    };
    renderWithClient(
      <AuthGate>
        <UploaderProvider uploader={instant}>
          <QuickEntry companyId={ID} />
        </UploaderProvider>
      </AuthGate>,
      withAuth(fake, auth),
    );
    const form = await screen.findByRole("form", { name: "Add an entry" });
    const bar = within(form);
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Half a thought");
    await pick(form, png());
    await waitFor(() => expect(bar.getByRole("status").textContent).toContain("uploaded"));

    state.status = authStatus({ user: null });
    act(() => notifyUnauthorized());
    await screen.findByRole("heading", { name: "Sign in" });
    state.status = authStatus({ user: TEST_USER });
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Sign in" })?.textContent).toBeUndefined(),
    );

    const again = within(screen.getByRole("form", { name: "Add an entry" }));
    expect((again.getByRole("textbox", { name: "Note" }) as HTMLTextAreaElement).value).toBe(
      "Half a thought",
    );
    expect(again.getByText("trust-page.png")).toBeTruthy();
    await user.click(again.getByRole("button", { name: "Add entry" }));
    await waitFor(() => expect(lead(fake).entries.$post).toHaveBeenCalledTimes(1));
    const call = lead(fake).entries.$post.mock.calls[0]?.[0] as {
      json: { text: string; attachmentIds: string[] };
    };
    expect(call.json.text).toBe("Half a thought");
    expect(call.json.attachmentIds).toHaveLength(1);
  });

  test("pressing Enter twice while the entry is being sent posts once", async () => {
    const { fake, bar } = await open(instant, holdEntry());
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Once{Enter}{Enter}");
    await user.click(bar.getByRole("button", { name: "Add entry" }));
    await act(async () => release());
    expect(lead(fake).entries.$post).toHaveBeenCalledTimes(1);
  });

  test("text typed while the entry is being sent is kept", async () => {
    const { bar } = await open(instant, holdEntry());
    const user = userEvent.setup();
    const field = bar.getByRole("textbox", { name: "Note" }) as HTMLTextAreaElement;
    await user.type(field, "First{Enter}");
    await user.type(field, "Second");
    await act(async () => release());
    await waitFor(() => expect(bar.getByRole("status").textContent).toContain("Entry added"));
    expect(field.value).toBe("Second");
  });

  test("a file added while the entry is being sent stays in the bar and is posted with the next entry", async () => {
    const { fake, bar, form } = await open(instant, holdEntry());
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "First{Enter}");
    await pick(form, png("late.png", 10));
    await waitFor(() => expect(bar.getByRole("status").textContent).toContain("late.png uploaded"));
    await act(async () => release());
    await waitFor(() => expect(bar.getByRole("status").textContent).toContain("Entry added"));
    expect(bar.getByText("late.png")).toBeTruthy();
    expect(lead(fake).attachments[":id"].$delete).not.toHaveBeenCalled();
    lead(fake).entries.$post.mockImplementation(async (_request?: unknown) => reply(201, {}));
    await user.click(bar.getByRole("button", { name: "Add entry" }));
    await waitFor(() => expect(lead(fake).entries.$post).toHaveBeenCalledTimes(2));
    const second = lead(fake).entries.$post.mock.calls[1]?.[0] as {
      json: { attachmentIds: string[] };
    };
    expect(second.json.attachmentIds).toEqual([await issuedId(fake)]);
  });

  test("one of several files failing blocks adding until it is removed; the others are posted", async () => {
    const { uploader, waiting } = gated();
    const { fake, bar, form } = await open(uploader);
    const user = userEvent.setup();
    await pick(form, png("a.png", 10), png("b.png", 10), png("c.png", 10));
    await waitFor(() => expect(waiting).toHaveLength(3));
    await act(async () => {
      waiting[0]?.resolve();
      waiting[1]?.reject();
      waiting[2]?.resolve();
    });
    expect(await bar.findByText("Upload failed")).toBeTruthy();
    const add = bar.getByRole("button", { name: "Add entry" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await user.click(bar.getByRole("button", { name: "Remove b.png" }));
    await waitFor(() => expect(add.disabled).toBe(false));
    await user.click(add);
    await waitFor(() => expect(lead(fake).entries.$post).toHaveBeenCalledTimes(1));
    const call = lead(fake).entries.$post.mock.calls[0]?.[0] as {
      json: { attachmentIds: string[] };
    };
    expect(call.json.attachmentIds).toHaveLength(2);
  });

  test("a file of exactly 50 MiB is accepted", async () => {
    const { fake, form } = await open();
    await pick(form, png("edge.bin", MAX_ATTACHMENT_BYTES));
    await waitFor(() => expect(lead(fake).attachments.$post).toHaveBeenCalledTimes(1));
  });

  test("removing a file before its upload URL arrives discards the upload once issued", async () => {
    const fake = fakeLead([contactedLead()]);
    let issue = () => {};
    lead(fake).attachments.$post.mockImplementation(
      (_request?: unknown) =>
        new Promise((resolve) => {
          issue = () =>
            resolve(
              reply(201, {
                id: "11111111-1111-4111-8111-111111111111",
                uploadUrl: "https://store.example/put/x",
                expiresAt: "2026-12-02T10:10:00.000Z",
              }) as never,
            );
        }),
    );
    const { uploader, waiting } = gated();
    const { bar, form } = await open(uploader, fake);
    const user = userEvent.setup();
    await pick(form, png());
    await user.click(bar.getByRole("button", { name: "Remove trust-page.png" }));
    await act(async () => issue());
    await waitFor(() => expect(lead(fake).attachments[":id"].$delete).toHaveBeenCalledTimes(1));
    expect(waiting).toHaveLength(0);
  });

  test("leaving the page aborts uploads in flight and discards them", async () => {
    const { uploader, waiting } = gated();
    const fake = fakeLead([contactedLead()]);
    const view = renderLead(fake, "", { uploader });
    await screen.findByRole("region", { name: "Entries" });
    await pick(screen.getByRole("form", { name: "Add an entry" }), png());
    await waitFor(() => expect(waiting).toHaveLength(1));
    view.unmount();
    expect(waiting[0]?.signal.aborted).toBe(true);
    await waitFor(() => expect(lead(fake).attachments[":id"].$delete).toHaveBeenCalledTimes(1));
  });

  test("retrying a failed upload discards the old pending upload", async () => {
    const { uploader, waiting } = gated();
    const { fake, bar, form } = await open(uploader);
    const user = userEvent.setup();
    await pick(form, png());
    await waitFor(() => expect(waiting).toHaveLength(1));
    await act(async () => waiting[0]?.reject());
    await user.click(await bar.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(lead(fake).attachments[":id"].$delete).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(waiting).toHaveLength(2));
    await act(async () => waiting[1]?.resolve());
  });

  test("an entry refused for a changed file size keeps the text and files and says so", async () => {
    const fake = fakeLead([contactedLead()]);
    lead(fake).entries.$post.mockImplementation(async (_request?: unknown) =>
      reply(400, { error: "attachment_size_mismatch" }),
    );
    const { bar, form } = await open(instant, fake);
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Keep");
    await pick(form, png());
    await waitFor(() => expect(bar.getByRole("status").textContent).toContain("uploaded"));
    await user.click(bar.getByRole("button", { name: "Add entry" }));
    expect((await bar.findByRole("alert")).textContent).toContain("size changed");
    expect(bar.getByText("trust-page.png")).toBeTruthy();
  });

  test("an entry refused because storage is down says so", async () => {
    const fake = fakeLead([contactedLead()]);
    lead(fake).entries.$post.mockImplementation(async (_request?: unknown) =>
      reply(503, { error: "storage_unavailable" }),
    );
    const { bar } = await open(instant, fake);
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Keep{Enter}");
    expect((await bar.findByRole("alert")).textContent).toContain("File storage is unavailable");
  });

  test("a file dropped beside the entries panel does not navigate away", async () => {
    await open();
    const notCancelled = fireEvent.dragOver(document.body, { dataTransfer: { types: ["Files"] } });
    const dropped = fireEvent.drop(document.body, {
      dataTransfer: { types: ["Files"], files: [] },
    });
    expect(notCancelled).toBe(false);
    expect(dropped).toBe(false);
  });

  test("dragging files over the entries panel allows the drop", async () => {
    await open();
    const panel = screen.getByRole("region", { name: "Entries" });
    expect(fireEvent.dragOver(panel, { dataTransfer: { types: ["Files"] } })).toBe(false);
  });

  test("the drop hint stays until the last drag leave", async () => {
    await open();
    const panel = screen.getByRole("region", { name: "Entries" });
    const over = { dataTransfer: { types: ["Files"] } };
    await act(async () => {
      fireEvent.dragEnter(panel, over);
      fireEvent.dragEnter(panel, over);
      fireEvent.dragLeave(panel, over);
    });
    expect(screen.getByText("Drop files to attach them")).toBeTruthy();
    await act(async () => {
      fireEvent.dragLeave(panel, over);
    });
    expect(screen.queryByText("Drop files to attach them")).toBeNull();
  });

  test("without storage dragging files over the panel shows no drop hint", async () => {
    renderLead(fakeLead([contactedLead()]), "", { attachments: false });
    const panel = await screen.findByRole("region", { name: "Entries" });
    await act(async () => {
      fireEvent.dragEnter(panel, { dataTransfer: { types: ["Files"] } });
    });
    expect(screen.queryByText("Drop files to attach them")).toBeNull();
  });

  test("a refused file does not count towards the 20 files of an entry", async () => {
    const { fake, form } = await open();
    await pick(
      form,
      png("empty.txt", 0),
      ...Array.from({ length: 20 }, (_, i) => png(`f${i}.png`, 10)),
    );
    await waitFor(() => expect(lead(fake).attachments.$post).toHaveBeenCalledTimes(20));
  });

  test("Enter while composing text does not post it", async () => {
    const { fake, bar } = await open();
    const field = bar.getByRole("textbox", { name: "Note" });
    await userEvent.setup().type(field, "にほん");
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(lead(fake).entries.$post).not.toHaveBeenCalled();
  });

  test("the note is trimmed when posted", async () => {
    const { fake, bar } = await open();
    await userEvent.setup().type(bar.getByRole("textbox", { name: "Note" }), "  padded  {Enter}");
    await waitFor(() => expect(lead(fake).entries.$post).toHaveBeenCalledTimes(1));
    const sent = lead(fake).entries.$post.mock.calls[0]?.[0] as unknown as {
      json: { text: string };
    };
    expect(sent.json.text).toBe("padded");
  });

  test("focus returns to the note field after a file is removed", async () => {
    const { bar, form } = await open();
    const user = userEvent.setup();
    await pick(form, png());
    await waitFor(() => expect(bar.getByRole("status").textContent).toContain("uploaded"));
    await user.click(bar.getByRole("button", { name: "Remove trust-page.png" }));
    expect(document.activeElement).toBe(bar.getByRole("textbox", { name: "Note" }));
  });
});
