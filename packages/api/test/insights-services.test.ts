import { beforeEach, describe, expect, test } from "bun:test";
import type { InsightsPeriod, ServiceRow, ServicesSection } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { services } from "../src/db/schema";
import { M4_UPGRADE_AT } from "../src/insights/period";
import { readServices } from "../src/insights/services";
import { resetDb, testDb } from "./helpers";
import { move, seedLead, seedService } from "./insights-fixtures";

const NOW = new Date("2026-12-20T12:00:00Z");
const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

let db: Db;
let a: string;
let b: string;
let seq = 0;

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  a = await seedService(db, "audit", "Audit");
  b = await seedService(db, "build", "Build");
});

const lead = (admittedAt: Date = ago(60)) =>
  seedLead(db, { domain: `lead-${++seq}.example`, admittedAt });

const contact = (id: string, at: Date, pitched: string[] = [a]) =>
  move(db, id, "contacted", at, { services: pitched });

const section = (period: InsightsPeriod = "90d"): Promise<ServicesSection> =>
  readServices(db, period, NOW);

async function row(serviceId: string, period: InsightsPeriod = "90d"): Promise<ServiceRow> {
  const found = (await section(period)).rows.find((r) => r.serviceId === serviceId);
  if (!found) throw new Error(`no row for ${serviceId}`);
  return found;
}

const counts = (r: ServiceRow) => ({
  ready: r.ready,
  contacted: r.contacted,
  replied: r.replied,
  talking: r.talking,
  won: r.won,
  wonPitched: r.wonPitched,
  lost: r.lost,
});

const ids = async (period: InsightsPeriod = "90d") =>
  (await section(period)).rows.map((r) => r.serviceId);

describe("readServices", () => {
  test("a lead counts once toward each service pitched at its latest contact", async () => {
    await contact(await lead(), ago(10), [a, b]);
    const s = await section();
    expect(s.rows.map((r) => [r.name, r.slug, r.contacted])).toEqual([
      ["Audit", "audit", 1],
      ["Build", "build", 1],
    ]);
  });

  test("a re-pitch replaces the services judged", async () => {
    const id = await lead();
    await contact(id, ago(20), [a]);
    await contact(id, ago(10), [b]);
    expect(await ids()).toEqual([b]);
    expect((await row(b)).contacted).toBe(1);
  });

  test("replied and talking count when reached after the latest contact", async () => {
    const id = await lead();
    await contact(id, ago(20));
    await move(db, id, "replied", ago(18));
    await move(db, id, "talking", ago(16));
    await move(db, id, "contacted", ago(10), { services: [a] });
    expect(counts(await row(a))).toMatchObject({ contacted: 1, replied: 0, talking: 0 });

    const other = await lead();
    await contact(other, ago(10));
    await move(db, other, "talking", ago(5));
    expect(counts(await row(a))).toMatchObject({ contacted: 2, replied: 1, talking: 1 });
  });

  test("a reset lead not re-contacted is not contacted", async () => {
    const id = await lead();
    await contact(id, ago(20));
    await move(db, id, "ready", ago(10), { reset: true, actor: "user" });
    expect(await section()).toEqual({ rows: [], unlistedWon: 0 });
  });

  test("a reset lead re-contacted enters at the new contact and earlier replies don't count", async () => {
    const id = await lead(ago(200));
    await contact(id, ago(120));
    await move(db, id, "replied", ago(110));
    await move(db, id, "ready", ago(100), { reset: true, actor: "user" });
    await contact(id, ago(10));
    expect(counts(await row(a))).toMatchObject({ contacted: 1, replied: 0, talking: 0 });
  });

  test("a lead moved from ready straight to won counts in won, not in contacted", async () => {
    const pitchedNone = await lead();
    await move(db, pitchedNone, "ready", ago(20), { services: [b] });
    await move(db, pitchedNone, "won", ago(10), { services: [a], actor: "user" });
    const unlisted = await lead();
    await move(db, unlisted, "won", ago(10), { actor: "user" });
    const s = await section();
    expect(s.unlistedWon).toBe(1);
    expect(counts(await row(a))).toMatchObject({ contacted: 0, won: 1, wonPitched: 0 });
  });

  test("an unpitched win counts toward the service picked at won", async () => {
    const id = await lead();
    await contact(id, ago(20), [a]);
    await move(db, id, "won", ago(10), { services: [b], actor: "user" });
    expect(counts(await row(b))).toMatchObject({ contacted: 0, won: 1, wonPitched: 0 });
    expect(counts(await row(a))).toMatchObject({ contacted: 1, won: 0, wonPitched: 0 });

    const pitched = await lead();
    await contact(pitched, ago(20), [a]);
    await move(db, pitched, "won", ago(10), { services: [a, b], actor: "user" });
    expect(counts(await row(a))).toMatchObject({ contacted: 2, won: 1, wonPitched: 1 });
    expect(counts(await row(b))).toMatchObject({ contacted: 0, won: 2, wonPitched: 0 });
    expect((await section()).unlistedWon).toBe(0);
  });

  test("a won moved back to talking is not a win for any service", async () => {
    const id = await lead();
    await contact(id, ago(20));
    await move(db, id, "won", ago(10), { services: [a], actor: "user" });
    await move(db, id, "talking", ago(5), { actor: "user" });
    expect(counts(await row(a))).toMatchObject({ contacted: 1, talking: 1, won: 0, wonPitched: 0 });
    expect((await section()).unlistedWon).toBe(0);
  });

  test("lost counts toward the pitched services; cold is left out", async () => {
    const lost = await lead();
    await contact(lost, ago(20));
    await move(db, lost, "lost", ago(10), { actor: "user" });
    const cold = await lead();
    await contact(cold, ago(20));
    await move(db, cold, "cold", ago(10), { actor: "user" });
    expect(counts(await row(a))).toMatchObject({ contacted: 2, lost: 1, won: 0 });
  });

  test("a renamed service stays one row with its current name", async () => {
    await db.update(services).set({ name: "Old" }).where(eq(services.id, a));
    await contact(await lead(), ago(20));
    await db.update(services).set({ name: "New" }).where(eq(services.id, a));
    await contact(await lead(), ago(10));
    const s = await section();
    expect(s.rows.map((r) => [r.name, r.contacted])).toEqual([["New", 2]]);
  });

  test("ready counts a lead's first non-reset move to ready in the period toward the service on it", async () => {
    await move(db, await lead(ago(10)), "ready", ago(5), { services: [a] });
    await move(db, await lead(ago(10)), "ready", ago(5), { actor: "user" });
    expect(await ids()).toEqual([a]);
    expect(counts(await row(a))).toMatchObject({ ready: 1, contacted: 0 });

    const upgradeMove = await lead(new Date(M4_UPGRADE_AT.getTime() - 1));
    await move(db, upgradeMove, "ready", M4_UPGRADE_AT, { services: [b] });
    expect(await ids()).toEqual([a]);
    const atUpgrade = await lead(M4_UPGRADE_AT);
    await move(db, atUpgrade, "ready", ago(4), { services: [b] });
    expect((await row(b)).ready).toBe(1);

    const earlyOrdinary = await lead(new Date(M4_UPGRADE_AT.getTime() - DAY_MS));
    await move(db, earlyOrdinary, "ready", new Date(M4_UPGRADE_AT.getTime() + 1), {
      services: [b],
    });
    expect((await row(b)).ready).toBe(2);

    const reset = await lead(ago(15));
    await move(db, reset, "ready", ago(14), { services: [b] });
    await contact(reset, ago(12), [a]);
    await move(db, reset, "ready", ago(5), { services: [a], reset: true, actor: "user" });
    const resetOnly = await lead(ago(15));
    await contact(resetOnly, ago(12), [b]);
    await move(db, resetOnly, "ready", ago(5), { services: [a], reset: true, actor: "user" });
    expect(counts(await row(a))).toMatchObject({ ready: 1, contacted: 0 });
    expect(counts(await row(b))).toMatchObject({ ready: 3, contacted: 0 });
  });

  test("time to close per service over pitched leads now won or lost", async () => {
    const won = await lead();
    await contact(won, ago(40));
    await contact(won, ago(30));
    await move(db, won, "won", ago(10), { services: [a], actor: "user" });
    const lost = await lead();
    await contact(lost, ago(20));
    await move(db, lost, "lost", ago(15), { actor: "user" });
    await contact(await lead(), ago(20));
    const unpitched = await lead();
    await contact(unpitched, ago(80), [b]);
    await move(db, unpitched, "won", ago(5), { services: [a], actor: "user" });
    const skipped = await lead();
    await move(db, skipped, "won", ago(5), { services: [a], actor: "user" });

    expect((await row(a)).toClose).toEqual({ days: 17.5, of: 2 });
    expect((await row(b)).toClose).toEqual({ days: 75, of: 1 });
  });

  test("period bounds on the latest contact", async () => {
    await contact(await lead(ago(200)), ago(90));
    await contact(await lead(ago(200)), new Date(ago(90).getTime() - 1));
    expect((await row(a)).contacted).toBe(1);
    expect((await row(a, "all")).contacted).toBe(2);
  });

  test("won follows the cohort: a lead that entered before the period and is won in it counts in no row", async () => {
    const pitched = await lead(ago(200));
    await contact(pitched, ago(100));
    await move(db, pitched, "won", ago(10), { services: [b], actor: "user" });
    const unlisted = await lead(ago(200));
    await contact(unlisted, ago(100));
    await move(db, unlisted, "won", ago(10), { actor: "user" });
    expect(await section()).toEqual({ rows: [], unlistedWon: 0 });
    expect(counts(await row(b, "all"))).toMatchObject({ won: 1 });
    expect((await section("all")).unlistedWon).toBe(1);
  });

  test("nothing contacted, ready or won in the period gives no rows and unlistedWon 0", async () => {
    const old = await lead(ago(200));
    await move(db, old, "ready", ago(150), { services: [a] });
    await contact(old, ago(120));
    await move(db, old, "won", ago(100), { actor: "user" });
    await lead();
    expect(await section()).toEqual({ rows: [], unlistedWon: 0 });
  });
});
