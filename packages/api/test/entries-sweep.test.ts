import { beforeEach, describe, expect, test } from "bun:test";
import { asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { attachments, companies, leadEntries, leads } from "../src/db/schema";
import { objectKey } from "../src/entries/attachments";
import { SWEEP_BATCH, sweepAttachments } from "../src/entries/sweep";
import type { IssueInput, IssueRecorder } from "../src/issues/record";
import type { ObjectStore } from "../src/storage/store";
import { heldTransaction, resetDb, seedUser, testDb } from "./helpers";
import { type MemoryStore, memoryStore, timed } from "./memory-store";

const t = new Date("2026-12-01T10:00:00.250Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const COMPANY = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";

let db: Db;
let store: MemoryStore;
let userId: string;
let recorded: IssueInput[];
let issues: IssueRecorder;

const at = (offsetMs: number) => new Date(t.getTime() + offsetMs);

type State = "pending" | "deleting" | { entryId: string };

/** Inserts an attachment row created at `createdAt` in `state`, with its object in the store unless `stored` is false. */
async function attachment(
  createdAt: Date,
  state: State,
  opts: { stored?: boolean; attemptedAt?: Date } = {},
): Promise<{ id: string; key: string }> {
  const id = crypto.randomUUID();
  const key = objectKey(COMPANY, id);
  await db.insert(attachments).values({
    id,
    companyId: COMPANY,
    uploadedBy: userId,
    objectKey: key,
    filename: "pitch.pdf",
    contentType: "application/pdf",
    sizeBytes: 1_000,
    createdAt,
    entryId: typeof state === "object" ? state.entryId : null,
    deletedAt: state === "deleting" ? createdAt : null,
    purgeAttemptedAt: opts.attemptedAt ?? null,
  });
  if (opts.stored !== false) store.put(key, 1_000);
  return { id, key };
}

async function entryRow(createdAt: Date): Promise<string> {
  const [company] = await db
    .insert(companies)
    .values({ id: COMPANY, domain: "loman.example", name: "Loman" })
    .returning({ id: companies.id });
  if (!company) throw new Error("company not created");
  await db.insert(leads).values({ companyId: company.id, status: "ready", statusAt: createdAt });
  const [entry] = await db
    .insert(leadEntries)
    .values({ companyId: company.id, userId, text: "Sent the deck", createdAt })
    .returning({ id: leadEntries.id });
  if (!entry) throw new Error("entry not created");
  return entry.id;
}

const row = async (id: string) =>
  (await db.select().from(attachments).where(eq(attachments.id, id)))[0];
const rowIds = async () =>
  (await db.select({ id: attachments.id }).from(attachments).orderBy(asc(attachments.id))).map(
    (r) => r.id,
  );

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  userId = (await seedUser(db)).id;
  store = memoryStore();
  recorded = [];
  issues = { record: async (input) => void recorded.push(input) };
});

describe("sweepAttachments", () => {
  test("a deleting attachment loses its object at once and its row once its upload URL has expired", async () => {
    const a = await attachment(t, "deleting");

    expect(await sweepAttachments(db, store, at(MINUTE), issues)).toEqual({
      deleted: 1,
      failed: 0,
    });
    expect(store.keys()).toEqual([]);
    expect(await row(a.id)).toEqual(expect.objectContaining({ purgeAttemptedAt: at(MINUTE) }));

    await sweepAttachments(db, store, at(11 * MINUTE), issues);
    expect(await row(a.id)).toEqual(expect.objectContaining({ purgeAttemptedAt: at(11 * MINUTE) }));

    await sweepAttachments(db, store, at(11 * MINUTE + 1), issues);
    expect(await row(a.id)).toBeUndefined();
  });

  test("an object put through its URL after its row was marked deleting is removed once the URL expires", async () => {
    const a = await attachment(t, "deleting");
    await sweepAttachments(db, store, at(MINUTE), issues);
    expect(store.keys()).toEqual([]);

    store.put(a.key, 1_000);
    await sweepAttachments(db, store, at(16 * MINUTE), issues);

    expect(store.keys()).toEqual([]);
    expect(await row(a.id)).toBeUndefined();
  });

  test("a row tried less than a minute ago is skipped inside its upload window and retried after it", async () => {
    const inside = await attachment(t, "deleting", { attemptedAt: at(2 * MINUTE) });
    const past = await attachment(at(-HOUR), "deleting", { attemptedAt: at(2 * MINUTE) });

    expect(await sweepAttachments(db, store, at(2 * MINUTE + 30 * SECOND), issues)).toEqual({
      deleted: 1,
      failed: 0,
    });
    expect(store.keys()).toEqual([inside.key]);
    expect(await row(past.id)).toBeUndefined();

    await sweepAttachments(db, store, at(3 * MINUTE), issues);
    expect(store.keys()).toEqual([]);
    expect(await row(inside.id)).toEqual(
      expect.objectContaining({ purgeAttemptedAt: at(3 * MINUTE) }),
    );
  });

  test("rows that keep failing do not stop newer rows from being purged", async () => {
    for (let i = 0; i < 120; i++) {
      const stuck = await attachment(at(-DAY + i), "deleting");
      store.undeletable.add(stuck.key);
    }
    const freed: string[] = [];
    for (let i = 0; i < 5; i++) freed.push((await attachment(at(-HOUR + i), "deleting")).id);

    expect(await sweepAttachments(db, store, t, issues)).toEqual({ deleted: 0, failed: 100 });
    expect(await sweepAttachments(db, store, at(MINUTE), issues)).toEqual({
      deleted: 5,
      failed: 95,
    });

    for (const id of freed) expect(await row(id)).toBeUndefined();
    expect(await rowIds()).toHaveLength(120);
    expect(store.keys()).toHaveLength(120);
  });

  test("a pending upload older than 24 hours is collected and a younger one is left", async () => {
    const old = await attachment(at(-DAY - 1), "pending");
    const young = await attachment(at(-DAY + 1), "pending");

    expect(await sweepAttachments(db, store, t, issues)).toEqual({ deleted: 1, failed: 0 });

    expect(await row(old.id)).toBeUndefined();
    expect(await row(young.id)).toMatchObject({ deletedAt: null, purgeAttemptedAt: null });
    expect(store.keys()).toEqual([young.key]);
  });

  test("an attached file is never touched", async () => {
    const entryId = await entryRow(at(-30 * DAY));
    const a = await attachment(at(-30 * DAY), { entryId });

    expect(await sweepAttachments(db, store, t, issues)).toEqual({ deleted: 0, failed: 0 });

    expect(await row(a.id)).toMatchObject({ entryId, deletedAt: null, purgeAttemptedAt: null });
    expect(store.keys()).toEqual([a.key]);
  });

  test("a row whose object is already gone is removed", async () => {
    const a = await attachment(at(-HOUR), "deleting", { stored: false });

    expect(await sweepAttachments(db, store, t, issues)).toEqual({ deleted: 1, failed: 0 });

    expect(await row(a.id)).toBeUndefined();
  });

  test("a sweep against a hanging store ends", async () => {
    const first = await attachment(at(-2 * HOUR), "deleting");
    const second = await attachment(at(-HOUR), "deleting");
    store.hanging = true;

    expect(await sweepAttachments(db, timed(store, 50), t, issues)).toEqual({
      deleted: 0,
      failed: 1,
    });

    expect(await row(first.id)).toEqual(expect.objectContaining({ purgeAttemptedAt: t }));
    expect(await row(second.id)).toMatchObject({ purgeAttemptedAt: null });
    expect(store.keys()).toHaveLength(2);
    expect(recorded).toMatchObject([{ kind: "sweep:attachments", count: 1 }]);
  });

  test("a sweep starts no delete once its time budget is spent and leaves the untried rows for the next", async () => {
    for (let i = 0; i < 5; i++) await attachment(at(-HOUR + i), "deleting");
    const slow: ObjectStore = {
      ...store,
      delete: async (key) => {
        await Bun.sleep(60);
        await store.delete(key);
      },
    };

    const swept = await sweepAttachments(db, slow, t, issues, { budgetMs: 100 });

    expect(swept.failed).toBe(0);
    expect(swept.deleted).toBeGreaterThanOrEqual(1);
    expect(swept.deleted).toBeLessThan(5);
    expect(await rowIds()).toHaveLength(5 - swept.deleted);
    expect(
      await db.select().from(attachments).where(isNull(attachments.purgeAttemptedAt)),
    ).toHaveLength(5 - swept.deleted);
    expect(recorded).toEqual([]);
  });

  test("a sweep whose budget is already spent still deletes one object", async () => {
    await attachment(at(-HOUR), "deleting");
    await attachment(at(-HOUR + 1), "deleting");

    expect(await sweepAttachments(db, store, t, issues, { budgetMs: 0 })).toEqual({
      deleted: 1,
      failed: 0,
    });
    expect(await rowIds()).toHaveLength(1);
  });

  test("a failed delete keeps the row and records one issue; the next sweep finishes it", async () => {
    const a = await attachment(at(-HOUR), "deleting");
    const b = await attachment(at(-HOUR + 1), "deleting");
    store.failing = true;

    expect(await sweepAttachments(db, store, t, issues)).toEqual({ deleted: 0, failed: 2 });

    expect(await row(a.id)).toEqual(expect.objectContaining({ purgeAttemptedAt: t }));
    expect(await row(b.id)).toEqual(expect.objectContaining({ purgeAttemptedAt: t }));
    expect(store.keys()).toHaveLength(2);
    expect(recorded).toEqual([
      {
        level: "error",
        source: "api",
        kind: "sweep:attachments",
        message: "could not delete 2 objects",
        count: 2,
      },
    ]);

    store.failing = false;
    expect(await sweepAttachments(db, store, at(MINUTE), issues)).toEqual({
      deleted: 2,
      failed: 0,
    });
    expect(await rowIds()).toEqual([]);
    expect(store.keys()).toEqual([]);
    expect(recorded).toHaveLength(1);
  });

  test("attachments orphaned by a removed entry row are collected after 24 hours", async () => {
    const entryId = await entryRow(t);
    const a = await attachment(t, { entryId });
    await db.delete(leadEntries).where(eq(leadEntries.id, entryId));

    await sweepAttachments(db, store, at(DAY - 1), issues);
    expect(store.keys()).toEqual([a.key]);
    expect(await row(a.id)).toMatchObject({ deletedAt: null });

    await sweepAttachments(db, store, at(DAY + 1), issues);
    expect(store.keys()).toEqual([]);
    expect(await row(a.id)).toBeUndefined();
  });

  test("at most 100 rows are handled per sweep", async () => {
    for (let i = 0; i <= SWEEP_BATCH; i++) await attachment(at(-HOUR + i), "deleting");

    expect(await sweepAttachments(db, store, t, issues)).toEqual({ deleted: 100, failed: 0 });

    expect(await rowIds()).toHaveLength(1);
    expect(store.keys()).toHaveLength(1);
  });

  test("a pending row another transaction holds is left for a later sweep", async () => {
    const held = await attachment(at(-2 * DAY), "pending");
    const free = await attachment(at(-2 * DAY), "pending");
    const lock = await heldTransaction(db, (tx) =>
      tx.select().from(attachments).where(eq(attachments.id, held.id)).for("update"),
    );
    try {
      expect(await sweepAttachments(db, store, t, issues)).toEqual({ deleted: 1, failed: 0 });
    } finally {
      lock.release();
      await lock.done;
    }

    expect(await row(free.id)).toBeUndefined();
    expect(await row(held.id)).toMatchObject({ deletedAt: null });
    expect(store.keys()).toEqual([held.key]);
  });

  test("without a store the sweep does nothing", async () => {
    const pending = await attachment(at(-2 * DAY), "pending");
    const deleting = await attachment(at(-HOUR), "deleting");

    expect(await sweepAttachments(db, null, t, issues)).toEqual({ deleted: 0, failed: 0 });

    expect(
      await db
        .select({ id: attachments.id })
        .from(attachments)
        .where(isNull(attachments.deletedAt)),
    ).toEqual([{ id: pending.id }]);
    expect(await row(deleting.id)).toMatchObject({ purgeAttemptedAt: null });
    expect(store.keys()).toHaveLength(2);
  });
});
