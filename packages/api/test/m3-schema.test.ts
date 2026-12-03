import { beforeEach, describe, expect, test } from "bun:test";
import type { Service } from "@willy/shared";
import { eq } from "drizzle-orm";
import { backfillSignalKeys } from "../src/db/backfill";
import type { Db } from "../src/db/client";
import { companies, services, signalFirstSeen, signals } from "../src/db/schema";
import { createServiceCommand, editService, setServiceState } from "../src/services/commands";
import { importServices } from "../src/services/repo";
import { resetDb, serviceStamp, testDb, webActor } from "./helpers";

let db: Db;

const LONG_AGO = new Date("2026-01-01T00:00:00Z");

const svc = (over: Partial<Service> = {}): Service => ({
  slug: "loman-review",
  name: "Loman review",
  pitch: "pitch",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 1,
  active: true,
  rules: [],
  llmThreshold: 25,
  ...over,
});

async function rulesUpdatedAt(slug: string) {
  const [row] = await db.select().from(services).where(eq(services.slug, slug));
  if (!row) throw new Error(`service ${slug} not found`);
  return row.rulesUpdatedAt;
}

async function agedService(over: Partial<Service> = {}, activate = true) {
  await createServiceCommand(db, svc(over), await webActor(db), new Date());
  if (activate) await setServiceState(db, "loman-review", "active", await webActor(db), new Date());
  await db.update(services).set({ rulesUpdatedAt: LONG_AGO });
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("service rules timestamp", () => {
  test("deactivating a service bumps rulesUpdatedAt", async () => {
    await agedService();
    await setServiceState(db, "loman-review", "inactive", await webActor(db), new Date());
    expect((await rulesUpdatedAt("loman-review")).getTime()).toBeGreaterThan(LONG_AGO.getTime());
  });

  test("changing the threshold through an import bumps rulesUpdatedAt", async () => {
    await agedService();
    await importServices(db, [svc({ llmThreshold: 40 })], 2, await webActor(db), new Date());
    expect((await rulesUpdatedAt("loman-review")).getTime()).toBeGreaterThan(LONG_AGO.getTime());
  });

  test("an edit that leaves rules, threshold and active alone keeps rulesUpdatedAt", async () => {
    await agedService({ active: false }, false);
    const { slug: _, active: __, ...fields } = svc({ name: "Renamed", pitch: "new pitch" });
    const actor = await webActor(db);
    const basedOn = await serviceStamp(db, "loman-review");
    await editService(db, "loman-review", fields, basedOn, actor, new Date());
    await importServices(db, [svc({ name: "Renamed again", active: false })], 2, actor, new Date());
    expect(await rulesUpdatedAt("loman-review")).toEqual(LONG_AGO);
  });
});

describe("signal key backfill", () => {
  test("backfill keys existing rows and sets first-seen", async () => {
    const [acme] = await db
      .insert(companies)
      .values({ domain: "wagner.example", name: "Wagner Co" })
      .returning();
    if (!acme) throw new Error("company not created");
    const row = (step: "dns" | "http", provider: string, observedAt: string) => ({
      companyId: acme.id,
      step,
      type: "mx_provider" as const,
      value: { provider },
      url: "https://wagner.example",
      strength: "medium" as const,
      observedAt: new Date(observedAt),
    });
    await db
      .insert(signals)
      .values([
        row("dns", "Google", "2026-11-01T00:00:00Z"),
        row("dns", " google ", "2026-11-02T00:00:00Z"),
        row("dns", "Fastmail", "2026-11-03T00:00:00Z"),
        row("http", "Google", "2026-11-04T00:00:00Z"),
      ]);

    expect(await backfillSignalKeys(db)).toBe(3);

    const rows = await db.select().from(signals);
    expect(rows.map((r) => [r.step, r.key, r.observedAt.toISOString()]).sort()).toEqual([
      ["dns", "mx_provider:fastmail", "2026-11-03T00:00:00.000Z"],
      ["dns", "mx_provider:google", "2026-11-01T00:00:00.000Z"],
      ["http", "mx_provider:google", "2026-11-04T00:00:00.000Z"],
    ]);
    const firstSeen = await db.select().from(signalFirstSeen);
    expect(firstSeen.map((r) => [r.key, r.firstSeenAt.toISOString()]).sort()).toEqual([
      ["mx_provider:fastmail", "2026-11-03T00:00:00.000Z"],
      ["mx_provider:google", "2026-11-01T00:00:00.000Z"],
    ]);
    expect(await backfillSignalKeys(db)).toBe(0);
  });
});
