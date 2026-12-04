import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_FILTERS } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, leadEntries, leads } from "../src/db/schema";
import { issueRecorder } from "../src/issues/record";
import { databaseNow } from "../src/live/as-of";
import { buildPayload } from "../src/live/background/builds";
import { createListSource } from "../src/sources/repo";
import { createWorkerToken } from "../src/workers/tokens";
import { captureLogs, testApp } from "./helpers";

const NOW = new Date("2026-12-01T10:00:00Z");
const MAX_BODY_BYTES = 524_288;
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";

type Setup = Awaited<ReturnType<typeof testApp>>;
let setup: Setup;
let db: Db;

beforeEach(async () => {
  setup = await testApp({ now: () => NOW });
  db = setup.db;
});

async function lead(domain = "loman.example"): Promise<string> {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company insert returned no row");
  await db.insert(leads).values({ companyId: row.id, status: "ready", statusAt: NOW });
  return row.id;
}

async function entry(companyId: string, text = "Called Howard."): Promise<string> {
  const [row] = await db
    .insert(leadEntries)
    .values({ companyId, userId: setup.user.id, text, createdAt: NOW })
    .returning({ id: leadEntries.id });
  return row?.id as string;
}

const build = (subject: string, itemIds: string[] = []) =>
  buildPayload(db, { subject, itemIds }, { now: () => NOW });

async function built(subject: string, itemIds: string[] = []) {
  const [result] = await build(subject, itemIds);
  expect(result).toBeDefined();
  return {
    subject: result?.subject,
    ...(JSON.parse(result?.body as string) as { asOf: string; data: unknown; deleted?: true }),
  };
}

const route = async (path: string) => {
  const res = await setup.app.request(path);
  expect(res.status).toBe(200);
  return res.json();
};

describe("live payload builds", () => {
  test("each payload parses with its schema and equals what its route returns for the same object", async () => {
    const id = await lead();
    const entryId = await entry(id);
    await createWorkerToken(db, "loman");
    await createListSource(db, {
      name: "Mine",
      config: {
        url: "https://example.com/list.md",
        format: "markdown",
        columns: { name: "Company", domain: "Domain" },
        extraColumns: [],
      },
      filters: DEFAULT_FILTERS,
      intervalMinutes: 1440,
      maxNewPerRun: 200,
      enabled: false,
    });
    await issueRecorder(db, silentLogger, () => NOW).record({
      level: "error",
      source: "job",
      kind: "ping",
      message: "boom",
    });

    const detail = await built(`lead.${id}`);
    expect(detail.subject).toBe(`willy.lead.${id}`);
    expect(detail.data).toEqual(await route(`/leads/${id}`));

    const log = (await route(`/leads/${id}/log`)) as { items: unknown[]; entryCount: number };
    const logged = await built(`leadLog.${id}`, [entryId]);
    expect(logged.subject).toBe(`willy.lead.${id}.log`);
    expect(logged.data).toEqual({ items: log.items, removed: [], entryCount: log.entryCount });

    const board = (await route("/leads/ready")) as { items: unknown[] };
    const cards = await built("leads", [id]);
    expect(cards.subject).toBe("willy.leads");
    expect(cards.data).toEqual({ cards: board.items, removed: [] });

    expect((await built("queue")).data).toEqual(await route("/pipelines/queue"));
    expect((await built("pipelines")).data).toEqual(await route("/pipelines?state=active"));
    expect((await built("workers")).data).toEqual(await route("/workers"));
    expect((await built("issues.open")).data).toEqual(await route("/issues?state=open"));
    expect((await built("issues.resolved")).data).toEqual(await route("/issues?state=resolved"));
    expect((await built("sources")).data).toEqual(await route("/sources"));
    expect(await built("settings")).toMatchObject({ subject: "willy.settings", data: null });
  });

  test("a deleted company's lead payload is deleted", async () => {
    const id = await lead();
    await db.delete(companies).where(sql`id = ${id}`);
    expect(await built(`lead.${id}`)).toMatchObject({ data: null, deleted: true });
    expect(await built(`leadLog.${id}`, ["x"])).toMatchObject({ data: null, deleted: true });
    expect(await built("leads", [id])).toMatchObject({
      data: { cards: [], removed: [id] },
    });
  });

  test("a removed entry is listed in removed", async () => {
    const id = await lead();
    const kept = await entry(id);
    const { data } = await built(`leadLog.${id}`, [kept, UNKNOWN_ID]);
    expect(data).toMatchObject({ removed: [UNKNOWN_ID], entryCount: 1 });
    expect((data as { items: unknown[] }).items).toHaveLength(1);
  });

  test("a build between 256 and 512 KiB is published", async () => {
    const id = await lead();
    const mid = await entry(id, "x".repeat(300_000));
    const [result] = await buildPayload(
      db,
      { subject: `leadLog.${id}`, itemIds: [mid] },
      { now: () => NOW },
    );
    expect(JSON.parse(result?.body as string).data).not.toBeNull();
  });

  test("a build over 512 KiB publishes data null and logs at debug", async () => {
    const logs = captureLogs();
    const id = await lead();
    const big = await entry(id, "x".repeat(MAX_BODY_BYTES));
    const [result] = await buildPayload(
      db,
      { subject: `leadLog.${id}`, itemIds: [big] },
      { now: () => NOW, logger: logs.logger },
    );
    const envelope = JSON.parse(result?.body as string);
    expect(envelope.data).toBeNull();
    expect(envelope.deleted).toBeUndefined();
    expect(logs.records().some((r) => r.level === 20)).toBe(true);
    expect(logs.records().some((r) => (r.level as number) >= 40)).toBe(false);
  });

  test("a throwing build publishes data null", async () => {
    const logs = captureLogs();
    let calls = 0;
    const failing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "execute") return Reflect.get(target, prop, receiver);
        return (...args: Parameters<Db["execute"]>) => {
          if (++calls > 1) throw new Error("boom");
          return target.execute(...args);
        };
      },
    });
    const [result] = await buildPayload(
      failing,
      { subject: "queue", itemIds: [] },
      { now: () => NOW, logger: logs.logger },
    );
    const envelope = JSON.parse(result?.body as string);
    expect(envelope).toMatchObject({ data: null });
    expect(envelope.deleted).toBeUndefined();
    expect(logs.records().some((r) => r.level === 50)).toBe(true);
  });

  test("asOf is not before the commit of the write it reports", async () => {
    const id = await lead();
    const entryId = await entry(id);
    const at = await databaseNow(db);
    const { asOf, data } = await built(`leadLog.${id}`, [entryId]);
    expect(new Date(asOf).getTime()).toBeGreaterThanOrEqual(new Date(at).getTime());
    expect((data as { items: unknown[] }).items).toHaveLength(1);
  });
});
