import { beforeEach, describe, expect, test } from "bun:test";
import { type Entry, MAX_ATTACHMENT_BYTES, type Upload } from "@willy/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { attachments, companies, leadEntries, leads } from "../src/db/schema";
import { objectKey, purgeAttachments } from "../src/entries/attachments";
import { deleteEntry } from "../src/entries/write";
import { type ObjectStore, StoreUnavailableError } from "../src/storage/store";
import { captureLogs, heldTransaction, lockWaits, testApp } from "./helpers";
import { type MemoryStore, memoryStore } from "./memory-store";

type Setup = Awaited<ReturnType<typeof testApp>>;

const t = new Date("2026-12-01T10:00:00.250Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";

let clock: Date;
let store: MemoryStore;
let setup: Setup;
let db: Db;

/** A store whose `stat` and `delete` give up after `ms`, as `s3Store` does after its timeout. */
function timed(inner: ObjectStore, ms: number): ObjectStore {
  const bounded = <T>(work: Promise<T>) =>
    Promise.race([
      work,
      Bun.sleep(ms).then(() => {
        throw new StoreUnavailableError("timed out");
      }),
    ]);
  return {
    ...inner,
    stat: (key) => bounded(inner.stat(key)),
    delete: (key) => bounded(inner.delete(key)),
  };
}

async function start(
  storage: ObjectStore | null = store,
  opts: Parameters<typeof testApp>[0] = {},
) {
  setup = await testApp({ now: () => clock, storage, ...opts });
  db = setup.db;
}

async function lead(domain = "loman.example", withLead = true): Promise<string> {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company insert returned no row");
  if (withLead) await db.insert(leads).values({ companyId: row.id, status: "ready", statusAt: t });
  return row.id;
}

const post = async (path: string, body: unknown) =>
  setup.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const del = async (path: string) => setup.app.request(path, { method: "DELETE" });

async function askUpload(companyId: string, size: number, filename = "pitch.pdf") {
  return post(`/leads/${companyId}/attachments`, {
    filename,
    contentType: "application/pdf",
    size,
  });
}

/** An upload whose object is in the store with `stored` bytes. */
async function uploaded(companyId: string, size = 1_000, stored = size, filename?: string) {
  const res = await askUpload(companyId, size, filename);
  expect(res.status).toBe(201);
  const upload = (await res.json()) as Upload;
  store.put(objectKey(companyId, upload.id), stored);
  return upload.id;
}

const writeEntry = (companyId: string, body: { text?: string; attachmentIds?: string[] }) =>
  post(`/leads/${companyId}/entries`, body);

async function entry(companyId: string, text: string, attachmentIds: string[] = []) {
  const res = await writeEntry(companyId, { text, attachmentIds });
  expect(res.status).toBe(201);
  return (await res.json()) as Entry;
}

const attachmentRows = () => db.select().from(attachments).orderBy(asc(attachments.createdAt));
const attachmentRow = async (id: string) =>
  (await db.select().from(attachments).where(eq(attachments.id, id)))[0];
const entryCount = async () =>
  (await db.select({ n: sql<number>`count(*)::int` }).from(leadEntries))[0]?.n;
const lastEntryAt = async (companyId: string) =>
  (await db.select().from(leads).where(eq(leads.companyId, companyId)))[0]?.lastEntryAt;

/** Waits until `check` holds, for work the request started without awaiting. */
async function eventually(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 2_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await Bun.sleep(5);
  }
}

beforeEach(async () => {
  clock = t;
  store = memoryStore();
  await start();
});

describe("writing an entry", () => {
  test("a text entry is written with its author and time and sets last_entry_at", async () => {
    const id = await lead();
    const written = await entry(id, "  Called Howard, he wants a demo.  ");
    expect(written).toEqual({
      id: expect.any(String),
      text: "Called Howard, he wants a demo.",
      author: { id: setup.user.id, name: "Linda Loman" },
      createdAt: t.toISOString(),
      attachments: [],
    });
    expect(await lastEntryAt(id)).toEqual(t);
  });

  test("an empty entry without attachments is 400", async () => {
    const id = await lead();
    for (const body of [{}, { text: "   " }, { text: "", attachmentIds: [] }]) {
      const res = await writeEntry(id, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: "invalid_request",
        issues: [{ path: ["text"], message: "entry_empty" }],
      });
    }
    expect((await setup.app.request(`/leads/${id}/entries`, { method: "POST" })).status).toBe(400);
    expect(await entryCount()).toBe(0);
  });

  test("an entry with two uploaded files lists both", async () => {
    const id = await lead();
    const first = await uploaded(id, 1_000, 1_000, "pitch.pdf");
    clock = new Date(t.getTime() + SECOND);
    const second = await uploaded(id, 2_000, 2_000, "photo.png");
    const written = await entry(id, "", [second, first]);
    expect(written.attachments).toEqual([
      {
        id: first,
        entryId: written.id,
        filename: "pitch.pdf",
        contentType: "application/pdf",
        size: 1_000,
        createdAt: t.toISOString(),
        preview: null,
        inline: true,
      },
      expect.objectContaining({ id: second, filename: "photo.png", size: 2_000 }),
    ]);
    const rows = await attachmentRows();
    expect(rows.map((r) => [r.entryId, r.deletedAt])).toEqual([
      [written.id, null],
      [written.id, null],
    ]);
  });

  test("an entry naming an upload whose object is missing is 409 upload_incomplete and nothing is written", async () => {
    const id = await lead();
    const present = await uploaded(id);
    const res = await askUpload(id, 500);
    const missing = ((await res.json()) as Upload).id;
    const answer = await writeEntry(id, { text: "two files", attachmentIds: [present, missing] });
    expect(answer.status).toBe(409);
    expect(await answer.json()).toEqual({ error: "upload_incomplete" });
    expect(await entryCount()).toBe(0);
    expect((await attachmentRows()).map((r) => [r.entryId, r.deletedAt])).toEqual([
      [null, null],
      [null, null],
    ]);
    expect(await lastEntryAt(id)).toBeNull();
  });

  test("once the missing object arrives the same entry is written", async () => {
    const id = await lead();
    const res = await askUpload(id, 500);
    const pending = ((await res.json()) as Upload).id;
    expect((await writeEntry(id, { attachmentIds: [pending] })).status).toBe(409);
    store.put(objectKey(id, pending), 500);
    expect((await writeEntry(id, { attachmentIds: [pending] })).status).toBe(201);
  });

  test("an object larger than its declared size refuses the entry and marks the attachment deleting", async () => {
    const id = await lead();
    const good = await uploaded(id);
    const swapped = await uploaded(id, 1_000, 9_000_000);
    const res = await writeEntry(id, { text: "two files", attachmentIds: [good, swapped] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "attachment_size_mismatch" });
    expect(await entryCount()).toBe(0);
    expect((await attachmentRow(swapped))?.deletedAt).toEqual(t);
    expect((await attachmentRow(good))?.deletedAt).toBeNull();
    await eventually(() => !store.keys().includes(objectKey(id, swapped)));
    expect(store.keys()).toEqual([objectKey(id, good)]);
    expect((await writeEntry(id, { attachmentIds: [swapped] })).status).toBe(400);
  });

  test("an object smaller than its declared size is refused too", async () => {
    const id = await lead();
    const short = await uploaded(id, 1_000, 999);
    const res = await writeEntry(id, { attachmentIds: [short] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "attachment_size_mismatch" });
    expect((await attachmentRow(short))?.deletedAt).toEqual(t);
  });

  test("an attachment of another lead, an unknown id and an already attached one are 400 unknown_attachment with nothing written", async () => {
    const id = await lead();
    const other = await lead("charley.example");
    const theirs = await uploaded(other);
    const attachedEarlier = await uploaded(id);
    await entry(id, "first", [attachedEarlier]);
    const mine = await uploaded(id);
    for (const foreign of [theirs, UNKNOWN_ID, attachedEarlier]) {
      const res = await writeEntry(id, { text: "second", attachmentIds: [mine, foreign] });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "unknown_attachment" });
    }
    expect(await entryCount()).toBe(1);
    expect((await attachmentRow(mine))?.entryId).toBeNull();
    expect((await attachmentRow(theirs))?.entryId).toBeNull();
  });

  test("a foreign attachment id is 400 without a stat", async () => {
    const id = await lead();
    const mine = await uploaded(id);
    const res = await writeEntry(id, { attachmentIds: [mine, UNKNOWN_ID] });
    expect(res.status).toBe(400);
    expect(store.stats).toBe(0);
  });

  test("a removed upload is 400 unknown_attachment without a stat", async () => {
    const id = await lead();
    const removed = await uploaded(id);
    expect((await del(`/leads/${id}/attachments/${removed}`)).status).toBe(204);
    const res = await writeEntry(id, { attachmentIds: [removed] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "unknown_attachment" });
    expect(store.stats).toBe(0);
  });

  test("an id given in capitals attaches the same upload", async () => {
    const id = await lead();
    const pending = await uploaded(id);
    const written = await entry(id, "", [pending.toUpperCase()]);
    expect(written.attachments.map((a) => a.id)).toEqual([pending]);
  });

  test("a 21st attachment is 400", async () => {
    const id = await lead();
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push(await uploaded(id));
    const res = await writeEntry(id, { attachmentIds: ids });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
    expect(store.stats).toBe(0);
    expect((await entry(id, "twenty", ids.slice(0, 20))).attachments).toHaveLength(20);
  });

  test("a filename with a NUL or a newline is 400, and so is entry text with a NUL", async () => {
    const id = await lead();
    for (const filename of ["a\u0000.pdf", "a\n.pdf", "", " "]) {
      expect((await askUpload(id, 10, filename)).status).toBe(400);
    }
    expect((await writeEntry(id, { text: "a\u0000b" })).status).toBe(400);
    expect(await attachmentRows()).toEqual([]);
    expect(await entryCount()).toBe(0);
  });

  test("an entry or an upload for a company without a lead row is 404", async () => {
    const bare = await lead("bare.example", false);
    for (const companyId of [bare, UNKNOWN_ID]) {
      const written = await writeEntry(companyId, { text: "hello" });
      expect(written.status).toBe(404);
      expect(await written.json()).toEqual({ error: "not_found" });
      expect((await askUpload(companyId, 10)).status).toBe(404);
    }
    expect(await attachmentRows()).toEqual([]);
    expect(await entryCount()).toBe(0);
  });

  test("an entry with files is 503 while the store hangs", async () => {
    const hanging = memoryStore();
    store = hanging;
    await start(timed(hanging, 50));
    const id = await lead();
    const pending = await uploaded(id);
    hanging.hanging = true;
    const res = await writeEntry(id, { text: "with a file", attachmentIds: [pending] });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "storage_unavailable" });
    expect(await entryCount()).toBe(0);
    expect((await attachmentRow(pending))?.entryId).toBeNull();
    hanging.hanging = false;
    expect((await writeEntry(id, { attachmentIds: [pending] })).status).toBe(201);
  });

  test("an entry with files is 503 while the store fails, and a text entry still works", async () => {
    const id = await lead();
    const pending = await uploaded(id);
    store.failing = true;
    expect((await writeEntry(id, { attachmentIds: [pending] })).status).toBe(503);
    expect((await attachmentRow(pending))?.deletedAt).toBeNull();
    expect((await writeEntry(id, { text: "no file" })).status).toBe(201);
  });

  test("without a store a text entry works and an upload is 503 storage_unavailable", async () => {
    await start(null);
    const id = await lead();
    expect((await writeEntry(id, { text: "plain" })).status).toBe(201);
    const res = await askUpload(id, 10);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "storage_unavailable" });
    const withFile = await writeEntry(id, { attachmentIds: [UNKNOWN_ID] });
    expect(withFile.status).toBe(503);
    expect(await attachmentRows()).toEqual([]);
  });

  test("entry creation waits for the company row lock", async () => {
    const id = await lead();
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT 1 FROM companies WHERE id = ${id} FOR SHARE`),
    );
    const pending = writeEntry(id, { text: "waiting" });
    await lockWaits(db, 1, pending);
    expect(await entryCount()).toBe(0);
    held.release();
    await held.done;
    expect((await pending).status).toBe(201);
  });

  test("two entries claiming the same upload at once: one is written, one is refused with nothing written", async () => {
    const id = await lead();
    const shared = await uploaded(id);
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT 1 FROM companies WHERE id = ${id} FOR UPDATE`),
    );
    const both = Promise.all([
      writeEntry(id, { text: "one", attachmentIds: [shared] }),
      writeEntry(id, { text: "two", attachmentIds: [shared] }),
    ]);
    await lockWaits(db, 2, both);
    held.release();
    await held.done;
    const statuses = (await both).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 400]);
    const rows = await db.select().from(leadEntries);
    expect(rows).toHaveLength(1);
    expect((await attachmentRow(shared))?.entryId).toBe(rows[0]?.id ?? "");
  });

  test("an upload removed while its entry waits for the lock refuses the entry", async () => {
    const id = await lead();
    const pending = await uploaded(id);
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT 1 FROM companies WHERE id = ${id} FOR UPDATE`),
    );
    const waiting = writeEntry(id, { text: "late", attachmentIds: [pending] });
    await lockWaits(db, 1, waiting);
    expect((await del(`/leads/${id}/attachments/${pending}`)).status).toBe(204);
    held.release();
    await held.done;
    const res = await waiting;
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "unknown_attachment" });
    expect(await entryCount()).toBe(0);
    expect(await lastEntryAt(id)).toBeNull();
  });

  test("last_entry_at never moves back when an entry is written with an earlier clock", async () => {
    const id = await lead();
    clock = new Date(t.getTime() + MINUTE);
    await entry(id, "later");
    clock = t;
    await entry(id, "earlier");
    expect(await lastEntryAt(id)).toEqual(new Date(t.getTime() + MINUTE));
  });
});

describe("uploads", () => {
  test("asking for an upload over 52428800 bytes is 400 attachment_too_large; exactly that size is accepted; 0 bytes is 400", async () => {
    const id = await lead();
    const over = await askUpload(id, MAX_ATTACHMENT_BYTES + 1);
    expect(over.status).toBe(400);
    expect(await over.json()).toEqual({ error: "attachment_too_large" });
    const overAndNameless = await askUpload(id, MAX_ATTACHMENT_BYTES + 1, "");
    expect(await overAndNameless.json()).toEqual({ error: "attachment_too_large" });
    const exact = await askUpload(id, MAX_ATTACHMENT_BYTES);
    expect(exact.status).toBe(201);
    const empty = await askUpload(id, 0);
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ error: "invalid_request" });
    expect(await attachmentRows()).toHaveLength(1);
  });

  test("an upload is a pending row and a ten-minute URL for its key", async () => {
    const id = await lead();
    const res = await post(`/leads/${id}/attachments`, {
      filename: "notes",
      contentType: "",
      size: 42,
    });
    expect(res.status).toBe(201);
    const upload = (await res.json()) as Upload;
    expect(upload).toEqual({
      id: expect.any(String),
      uploadUrl: `memory://PUT/leads/${id}/${upload.id}?expiresInSeconds=600`,
      expiresAt: new Date(t.getTime() + 10 * MINUTE).toISOString(),
    });
    expect(await attachmentRow(upload.id)).toMatchObject({
      companyId: id,
      entryId: null,
      uploadedBy: setup.user.id,
      filename: "notes",
      contentType: "application/octet-stream",
      sizeBytes: 42,
      createdAt: t,
      deletedAt: null,
    });
  });

  test("the object key never contains the file name", async () => {
    const id = await lead();
    const res = await askUpload(id, 10, '../../a "b".pdf');
    const upload = (await res.json()) as Upload;
    const row = await attachmentRow(upload.id);
    expect(row?.objectKey).toBe(`leads/${id}/${upload.id}`);
    expect(row?.filename).toBe('../../a "b".pdf');
    expect(upload.uploadUrl).not.toContain("a%20");
    expect(upload.uploadUrl).not.toContain("..");
  });

  test("a company id in capitals gives the same lower-case key", async () => {
    const id = await lead();
    const res = await askUpload(id.toUpperCase(), 10);
    const upload = (await res.json()) as Upload;
    expect((await attachmentRow(upload.id))?.objectKey).toBe(`leads/${id}/${upload.id}`);
  });

  test("removing a pending upload marks it deleting; an attached one is 404", async () => {
    const id = await lead();
    const pending = await uploaded(id);
    const attached = await uploaded(id);
    await entry(id, "kept", [attached]);
    expect((await del(`/leads/${id}/attachments/${pending}`)).status).toBe(204);
    expect((await attachmentRow(pending))?.deletedAt).toEqual(t);
    await eventually(() => !store.keys().includes(objectKey(id, pending)));
    const res = await del(`/leads/${id}/attachments/${attached}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect((await attachmentRow(attached))?.deletedAt).toBeNull();
    expect((await del(`/leads/${id}/attachments/${pending}`)).status).toBe(404);
    const other = await lead("charley.example");
    const theirs = await uploaded(other);
    expect((await del(`/leads/${id}/attachments/${theirs}`)).status).toBe(404);
    expect((await attachmentRow(theirs))?.deletedAt).toBeNull();
  });
});

describe("deleting an entry", () => {
  test("deleting an entry removes it and its objects", async () => {
    const id = await lead();
    const a = await uploaded(id);
    const b = await uploaded(id);
    const kept = await uploaded(id);
    const written = await entry(id, "two files", [a, b]);
    await entry(id, "keeper", [kept]);
    clock = new Date(t.getTime() + 20 * MINUTE);
    expect((await del(`/leads/${id}/entries/${written.id}`)).status).toBe(204);
    expect((await db.select().from(leadEntries)).map((e) => e.text)).toEqual(["keeper"]);
    await eventually(async () => (await attachmentRows()).length === 1);
    expect(store.keys()).toEqual([objectKey(id, kept)]);
  });

  test("an attachment deleted within its upload window loses its object but keeps its row", async () => {
    const id = await lead();
    const a = await uploaded(id);
    const written = await entry(id, "", [a]);
    const key = objectKey(id, a);
    clock = new Date(t.getTime() + 2 * MINUTE);
    expect((await del(`/leads/${id}/entries/${written.id}`)).status).toBe(204);
    await eventually(() => !store.keys().includes(key));
    await eventually(async () => (await attachmentRow(a))?.purgeAttemptedAt !== null);
    expect(await attachmentRow(a)).toMatchObject({ entryId: null, deletedAt: clock });

    store.put(key, 1_000);
    const atExpiry = new Date(t.getTime() + 11 * MINUTE);
    expect(await purgeAttachments(db, store, [a], atExpiry)).toEqual({ deleted: 1, failed: 0 });
    expect(store.keys()).toEqual([]);
    expect(await attachmentRow(a)).toMatchObject({ purgeAttemptedAt: atExpiry });

    store.put(key, 1_000);
    const after = new Date(atExpiry.getTime() + 1);
    expect(await purgeAttachments(db, store, [a], after)).toEqual({ deleted: 1, failed: 0 });
    expect(store.keys()).toEqual([]);
    expect(await attachmentRow(a)).toBeUndefined();
  });

  test("purging leaves pending and attached rows alone", async () => {
    const id = await lead();
    const pending = await uploaded(id);
    const attached = await uploaded(id);
    await entry(id, "", [attached]);
    const later = new Date(t.getTime() + 60 * MINUTE);
    expect(await purgeAttachments(db, store, [pending, attached, UNKNOWN_ID], later)).toEqual({
      deleted: 0,
      failed: 0,
    });
    expect(store.keys()).toHaveLength(2);
    expect(await attachmentRows()).toHaveLength(2);
  });

  test("a purge that fails keeps the row and records the attempt; a later one finishes it", async () => {
    const id = await lead();
    const a = await uploaded(id);
    expect((await del(`/leads/${id}/attachments/${a}`)).status).toBe(204);
    await eventually(() => store.keys().length === 0);
    store.put(objectKey(id, a), 1_000);
    store.failing = true;
    const later = new Date(t.getTime() + 20 * MINUTE);
    expect(await purgeAttachments(db, store, [a], later)).toEqual({ deleted: 0, failed: 1 });
    expect(await attachmentRow(a)).toMatchObject({ purgeAttemptedAt: later });
    store.failing = false;
    expect(await purgeAttachments(db, store, [a], later)).toEqual({ deleted: 1, failed: 0 });
    expect(await attachmentRow(a)).toBeUndefined();
    expect(store.keys()).toEqual([]);
  });

  test("a purge removes only the rows whose objects went", async () => {
    const id = await lead();
    const stuck = await uploaded(id);
    const freed = await uploaded(id);
    const written = await entry(id, "", [stuck, freed]);
    const ids = (await deleteEntry(db, id, written.id, t)) ?? [];
    const stuckKey = objectKey(id, stuck);
    const picky: ObjectStore = {
      ...store,
      delete: (key) =>
        key === stuckKey ? Promise.reject(new StoreUnavailableError("no")) : store.delete(key),
    };
    const later = new Date(t.getTime() + 20 * MINUTE);
    expect(await purgeAttachments(db, picky, ids, later)).toEqual({ deleted: 1, failed: 1 });
    expect(await attachmentRow(freed)).toBeUndefined();
    expect(await attachmentRow(stuck)).toMatchObject({ purgeAttemptedAt: later });
    expect(store.keys()).toEqual([stuckKey]);
  });

  test("deleting an entry while the store fails keeps the attachment rows as deleting and still answers 204", async () => {
    const logs = captureLogs();
    await start(store, { logger: logs.logger });
    const id = await lead();
    const a = await uploaded(id);
    const written = await entry(id, "", [a]);
    store.failing = true;
    clock = new Date(t.getTime() + 20 * MINUTE);
    expect((await del(`/leads/${id}/entries/${written.id}`)).status).toBe(204);
    expect(await entryCount()).toBe(0);
    await eventually(async () => (await attachmentRow(a))?.purgeAttemptedAt !== null);
    expect(await attachmentRow(a)).toMatchObject({ entryId: null, deletedAt: clock });
    expect(store.keys()).toEqual([objectKey(id, a)]);
    await eventually(() =>
      logs.records().some((r) => r.level === 50 && r.msg === "attachment objects not deleted"),
    );
  });

  test("deleting an entry answers while the store hangs", async () => {
    const id = await lead();
    const a = await uploaded(id);
    const written = await entry(id, "", [a]);
    store.hanging = true;
    const res = await del(`/leads/${id}/entries/${written.id}`);
    expect(res.status).toBe(204);
    expect(await attachmentRow(a)).toMatchObject({ entryId: null, deletedAt: t });
  });

  test("deleting the newest entry moves last_entry_at back to the previous one, and to null after the last", async () => {
    const id = await lead();
    const first = await entry(id, "first");
    clock = new Date(t.getTime() + MINUTE);
    const second = await entry(id, "second");
    expect(await lastEntryAt(id)).toEqual(clock);
    expect((await del(`/leads/${id}/entries/${second.id}`)).status).toBe(204);
    expect(await lastEntryAt(id)).toEqual(t);
    expect((await del(`/leads/${id}/entries/${first.id}`)).status).toBe(204);
    expect(await lastEntryAt(id)).toBeNull();
  });

  test("an entry of another lead is 404", async () => {
    const id = await lead();
    const other = await lead("charley.example");
    const a = await uploaded(other);
    const theirs = await entry(other, "theirs", [a]);
    const res = await del(`/leads/${id}/entries/${theirs.id}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect((await del(`/leads/${id}/entries/${UNKNOWN_ID}`)).status).toBe(404);
    expect(await entryCount()).toBe(1);
    expect((await attachmentRow(a))?.deletedAt).toBeNull();
    expect(store.keys()).toEqual([objectKey(other, a)]);
  });

  test("any user can delete another user's entry", async () => {
    const id = await lead();
    const written = await entry(id, "Linda's note");
    const biff = await setup.signIn("Biff Loman", "biff@loman.example");
    const res = await biff.request(`/leads/${id}/entries/${written.id}`, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(await entryCount()).toBe(0);
  });

  test("two deletes of one entry at once: one is 204, the other 404", async () => {
    const id = await lead();
    const written = await entry(id, "once");
    const statuses = (
      await Promise.all([
        del(`/leads/${id}/entries/${written.id}`),
        del(`/leads/${id}/entries/${written.id}`),
      ])
    )
      .map((r) => r.status)
      .sort();
    expect(statuses).toEqual([204, 404]);
  });

  test("entry deletion waits for the company row lock", async () => {
    const id = await lead();
    const written = await entry(id, "waiting");
    const held = await heldTransaction(db, (tx) =>
      tx.execute(sql`SELECT 1 FROM companies WHERE id = ${id} FOR SHARE`),
    );
    const pending = del(`/leads/${id}/entries/${written.id}`);
    await lockWaits(db, 1, pending);
    expect(await entryCount()).toBe(1);
    held.release();
    await held.done;
    expect((await pending).status).toBe(204);
  });
});
