import { beforeEach, describe, expect, test } from "bun:test";
import type { FoundByRow, InsightsPeriod } from "@willy/shared";
import { sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { readFoundBy } from "../src/insights/found-by";
import { M4_UPGRADE_AT } from "../src/insights/period";
import { resetDb, testDb } from "./helpers";
import { move, seedLead, seedPipeline, seedService } from "./insights-fixtures";

const NOW = new Date("2026-12-20T12:00:00Z");
const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);
const after = (from: Date, days: number) => new Date(from.getTime() + days * DAY_MS);

let db: Db;
let src: string;
let svc: string;
let seq = 0;

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  src = await seedPipeline(db, "yc");
  svc = await seedService(db, "audit", "Audit");
});

const lead = (admittedAt: Date, found: string[] = [src]) =>
  seedLead(db, { domain: `lead-${++seq}.example`, admittedAt, foundBy: found });

const contact = (id: string, at: Date) => move(db, id, "contacted", at, { services: [svc] });

async function row(period: InsightsPeriod = "90d", pipelineId = src): Promise<FoundByRow> {
  const rows = await readFoundBy(db, period, NOW);
  const found = rows.find((r) => r.pipelineId === pipelineId);
  if (!found) throw new Error(`no row for ${pipelineId}`);
  return found;
}

const counts = (r: FoundByRow) => ({
  admitted: r.admitted,
  ready: r.ready,
  contacted: r.contacted,
  inTalks: r.inTalks,
  won: r.won,
});

describe("readFoundBy", () => {
  test("a lead counts once toward every pipeline that found its company", async () => {
    const other = await seedPipeline(db, "hn");
    await lead(ago(5), [src, other]);
    const rows = await readFoundBy(db, "90d", NOW);
    expect(rows.map((r) => [r.name, r.admitted])).toEqual([
      ["hn", 1],
      ["yc", 1],
    ]);
  });

  test("the cohort is leads first seen in the period, followed to now", async () => {
    const old = await lead(ago(100));
    await contact(old, ago(1));
    const fresh = await lead(ago(10));
    await contact(fresh, NOW);
    expect(counts(await row())).toEqual({
      admitted: 1,
      ready: 1,
      contacted: 1,
      inTalks: 0,
      won: 0,
    });
  });

  test("period bounds", async () => {
    const since: Record<"30d" | "90d" | "12m", Date> = {
      "30d": ago(30),
      "90d": ago(90),
      "12m": new Date("2025-12-20T12:00:00Z"),
    };
    for (const [period, at] of Object.entries(since) as [InsightsPeriod, Date][]) {
      await resetDb(db);
      src = await seedPipeline(db, "yc");
      await lead(at);
      await lead(new Date(at.getTime() - 1));
      expect((await row(period)).admitted).toBe(1);
    }
    await lead(new Date("2020-03-01T00:00:00Z"));
    expect((await row("all")).admitted).toBe(3);
  });

  test("a move that skips steps reaches the steps it skipped", async () => {
    const id = await lead(ago(10));
    await move(db, id, "ready", ago(9));
    await move(db, id, "talking", ago(8));
    expect(counts(await row())).toMatchObject({ ready: 1, contacted: 1, inTalks: 1 });
  });

  test("corrected moves: steps stay reached, closed outcomes follow the current status", async () => {
    const back = await lead(ago(20));
    await contact(back, ago(19));
    await move(db, back, "talking", ago(18));
    await move(db, back, "contacted", ago(17));
    expect((await row()).inTalks).toBe(1);

    const unwon = await lead(ago(20));
    await contact(unwon, ago(19));
    await move(db, unwon, "won", ago(18));
    await move(db, unwon, "talking", ago(17));
    expect((await row()).won).toBe(0);

    const reopened = await lead(ago(20));
    await contact(reopened, ago(19));
    await move(db, reopened, "lost", ago(18));
    await move(db, reopened, "talking", ago(17));
    await move(db, reopened, "won", ago(16));
    expect(counts(await row())).toEqual({
      admitted: 3,
      ready: 3,
      contacted: 3,
      inTalks: 3,
      won: 1,
    });
  });

  test("a reset erases the contact before it", async () => {
    const id = await lead(ago(10));
    await contact(id, ago(9));
    await move(db, id, "replied", ago(8));
    await move(db, id, "new", ago(7), { reset: true, actor: "user" });
    expect(counts(await row())).toEqual({
      admitted: 1,
      ready: 1,
      contacted: 0,
      inTalks: 0,
      won: 0,
    });
  });

  test("a lead re-contacted after a reset counts its new contact only", async () => {
    const id = await lead(ago(10));
    await contact(id, ago(9));
    await move(db, id, "replied", ago(8));
    await move(db, id, "new", ago(7), { reset: true, actor: "user" });
    await contact(id, ago(6));
    expect(counts(await row())).toMatchObject({ contacted: 1, inTalks: 0 });
  });

  test("an exit keeps the steps reached", async () => {
    const id = await lead(ago(10));
    await contact(id, ago(9));
    await move(db, id, "disqualified", ago(8), { actor: "user" });
    expect((await row()).contacted).toBe(1);
  });

  test("time to ready is the median over leads admitted at or after the upgrade", async () => {
    const a = await lead(ago(10));
    await move(db, a, "ready", ago(9));
    const b = await lead(ago(10));
    await move(db, b, "ready", ago(7));
    expect((await row()).toReady).toEqual({ days: 2, of: 2 });

    const atUpgrade = await lead(M4_UPGRADE_AT);
    await move(db, atUpgrade, "ready", after(M4_UPGRADE_AT, 2));
    const before = await lead(new Date(M4_UPGRADE_AT.getTime() - 1));
    await move(db, before, "ready", after(M4_UPGRADE_AT, 0.5));
    const resetOnly = await lead(ago(10));
    await contact(resetOnly, ago(9));
    await move(db, resetOnly, "ready", ago(8), { reset: true, actor: "user" });
    expect((await row()).toReady).toEqual({ days: 2, of: 3 });
  });

  test("time to close is the median from first contact to the latest move into won or lost", async () => {
    const won = await lead(ago(40));
    await contact(won, ago(30));
    await move(db, won, "won", ago(20));
    const lost = await lead(ago(40));
    await contact(lost, ago(30));
    await move(db, lost, "lost", ago(10));
    expect((await row()).toClose).toEqual({ days: 15, of: 2 });

    const open = await lead(ago(40));
    await contact(open, ago(30));
    const dropped = await lead(ago(40));
    await move(db, dropped, "lost", ago(30), { actor: "user" });
    expect((await row()).toClose).toEqual({ days: 15, of: 2 });

    const repitched = await lead(ago(40));
    await contact(repitched, ago(35));
    await contact(repitched, ago(15));
    await move(db, repitched, "won", ago(5));
    expect((await row()).toClose).toEqual({ days: 20, of: 3 });
  });

  test("time to close measures from the first contact since the latest reset", async () => {
    const id = await lead(ago(40));
    await contact(id, ago(30));
    await move(db, id, "new", ago(25), { reset: true, actor: "user" });
    await contact(id, ago(10));
    await move(db, id, "won", NOW);
    expect((await row()).toClose).toEqual({ days: 10, of: 1 });
  });

  test("a lead closed with no contact since its last reset is left out of time to close only", async () => {
    const contacted = await lead(ago(40));
    await contact(contacted, ago(30));
    await move(db, contacted, "won", ago(20));
    const warm = await lead(ago(40));
    await move(db, warm, "ready", ago(30));
    await move(db, warm, "won", ago(25), { actor: "user" });
    const r = await row();
    expect(r.toClose).toEqual({ days: 10, of: 1 });
    expect(r.won).toBe(2);
  });

  test("time to close ends at the latest move into the current status", async () => {
    const id = await lead(ago(40));
    await contact(id, ago(30));
    await move(db, id, "won", ago(20));
    await move(db, id, "talking", ago(15));
    await move(db, id, "won", ago(10));
    expect((await row()).toClose).toEqual({ days: 20, of: 1 });
  });

  test("period bounds are taken in UTC whatever the session time zone", async () => {
    await lead(ago(90));
    await lead(new Date(ago(90).getTime() - 1));
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`set local timezone = 'Europe/Berlin'`);
      return readFoundBy(tx, "90d", NOW);
    });
    expect(rows.map((r) => r.admitted)).toEqual([1]);
  });

  test("rows order by admitted, then name", async () => {
    const b = await seedPipeline(db, "b-list");
    const a = await seedPipeline(db, "a-list");
    await lead(ago(5), [src]);
    await lead(ago(5), [src, b]);
    await lead(ago(5), [a]);
    const rows = await readFoundBy(db, "90d", NOW);
    expect(rows.map((r) => r.name)).toEqual(["yc", "a-list", "b-list"]);
  });

  test("nothing admitted in the period gives no rows", async () => {
    await lead(ago(40));
    expect(await readFoundBy(db, "30d", NOW)).toEqual([]);
  });
});
