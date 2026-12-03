import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { setRefreshPublisher, touch } from "../src/live/touch";
import { captureRefresh, testDb } from "./helpers";

let db: Db;
let refresh: ReturnType<typeof captureRefresh>;

beforeAll(async () => {
  db = await testDb();
});

afterEach(() => refresh?.restore());

const subjects = () => refresh.messages.map((m) => m.subject);

describe("touch", () => {
  test("a committed transaction publishes its topics once each", async () => {
    refresh = captureRefresh();
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      touch(tx, { kind: "lead", companyId: "c1" });
      touch(tx, { kind: "queue" });
      touch(tx, { kind: "lead", companyId: "c1" });
      touch(tx, { kind: "card", companyId: "c1" });
      touch(tx, { kind: "queue" });
      expect(refresh.messages).toEqual([]);
      return "done";
    });
    expect(result).toBe("done");
    expect(refresh.messages).toEqual([
      { subject: "refresh.lead.c1", itemIds: [] },
      { subject: "refresh.queue", itemIds: [] },
      { subject: "refresh.card.c1", itemIds: [] },
    ]);
  });

  test("a rolled-back transaction publishes nothing", async () => {
    refresh = captureRefresh();
    const failed = db.transaction(async (tx) => {
      touch(tx, { kind: "lead", companyId: "c1" });
      throw new Error("rolled back");
    });
    await expect(failed).rejects.toThrow("rolled back");
    expect(refresh.messages).toEqual([]);
  });

  test("a savepoint's topics publish with the outer commit, even when the savepoint rolled back", async () => {
    refresh = captureRefresh();
    await db.transaction(async (tx) => {
      await tx
        .transaction(async (sp) => {
          touch(sp, { kind: "pipelines" });
          throw new Error("savepoint rolled back");
        })
        .catch(() => {});
      expect(refresh.messages).toEqual([]);
    });
    expect(subjects()).toEqual(["refresh.pipelines"]);
  });

  test("a touch on a savepoint's transaction publishes with the outer commit", async () => {
    refresh = captureRefresh();
    await db.transaction(async (tx) => {
      await tx.transaction(async (sp) => {
        await sp.transaction(async (inner) => touch(inner, { kind: "card", companyId: "c2" }));
        touch(sp, { kind: "lead", companyId: "c2" });
      });
      expect(refresh.messages).toEqual([]);
    });
    expect(subjects()).toEqual(["refresh.card.c2", "refresh.lead.c2"]);
  });

  test("a touch on a savepoint's transaction after the commit publishes at once", async () => {
    refresh = captureRefresh();
    let leaked: Parameters<Parameters<Db["transaction"]>[0]>[0] | undefined;
    await db.transaction(async (tx) => {
      await tx.transaction(async (sp) => {
        leaked = sp;
      });
    });
    if (!leaked) throw new Error("savepoint did not run");
    touch(leaked, { kind: "workers" });
    expect(subjects()).toEqual(["refresh.workers"]);
  });

  test("a touch on the pool publishes at once", async () => {
    refresh = captureRefresh();
    touch(db, { kind: "settings" });
    expect(subjects()).toEqual(["refresh.settings"]);
  });

  test("an Issue recorded on the pool inside a transaction that then rolls back still publishes issues", async () => {
    refresh = captureRefresh();
    const failed = db.transaction(async (tx) => {
      touch(tx, { kind: "lead", companyId: "c3" });
      touch(db, { kind: "issues" });
      throw new Error("rolled back");
    });
    await expect(failed).rejects.toThrow("rolled back");
    expect(subjects()).toEqual(["refresh.issues"]);
  });

  test("an independent transaction opened inside another's callback publishes at its own commit, before the outer one", async () => {
    refresh = captureRefresh();
    await db.transaction(async (outer) => {
      touch(outer, { kind: "lead", companyId: "outer" });
      await db.transaction(async (inner) => touch(inner, { kind: "lead", companyId: "inner" }));
      expect(subjects()).toEqual(["refresh.lead.inner"]);
    });
    expect(subjects()).toEqual(["refresh.lead.inner", "refresh.lead.outer"]);
  });

  test("two log items of one lead in one transaction are one request with both ids", async () => {
    refresh = captureRefresh();
    await db.transaction(async (tx) => {
      touch(tx, { kind: "leadLog", companyId: "c4", itemId: "i1" });
      touch(tx, { kind: "leadLog", companyId: "c4", itemId: "i2" });
      touch(tx, { kind: "leadLog", companyId: "c4", itemId: "i1" });
    });
    expect(refresh.messages).toEqual([{ subject: "refresh.leadLog.c4", itemIds: ["i1", "i2"] }]);
  });

  test("a touch never throws when the publisher throws", async () => {
    refresh = captureRefresh();
    setRefreshPublisher({
      publish() {
        throw new Error("publisher down");
      },
    });
    expect(() => touch(db, { kind: "workers" })).not.toThrow();
    const result = await db.transaction(async (tx) => {
      touch(tx, { kind: "sources" });
      return 42;
    });
    expect(result).toBe(42);
  });
});
