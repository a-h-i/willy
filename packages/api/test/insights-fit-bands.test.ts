import { beforeEach, describe, expect, test } from "bun:test";
import type { FitBand, ServiceRow } from "@willy/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { fits } from "../src/db/schema";
import { readServices } from "../src/insights/services";
import { contactedFits } from "../src/leads/fit-history";
import { insertFit, resetDb, testDb } from "./helpers";
import { move, seedLead, seedService } from "./insights-fixtures";

const NOW = new Date("2026-12-20T12:00:00Z");
const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

let db: Db;
let a: string;
let b: string;
let n = 0;

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  a = await seedService(db, "audit", "Audit");
  b = await seedService(db, "build", "Build");
});

const lead = () => seedLead(db, { domain: `lead-${++n}.example`, admittedAt: ago(60) });

/** A fit of the service made at `at`, superseding the service's current one; returns its id. */
async function fit(
  companyId: string,
  serviceId: string,
  at: Date,
  score: number,
  snapshot: Parameters<typeof insertFit>[2] = {},
): Promise<string> {
  await db
    .update(fits)
    .set({ supersededAt: at })
    .where(
      and(eq(fits.companyId, companyId), eq(fits.serviceId, serviceId), isNull(fits.supersededAt)),
    );
  const row = await insertFit(db, { companyId, serviceId, score, createdAt: at }, snapshot);
  return row.id;
}

async function row(serviceId: string): Promise<ServiceRow> {
  const found = (await readServices(db, "90d", NOW)).rows.find((r) => r.serviceId === serviceId);
  if (!found) throw new Error(`no row for ${serviceId}`);
  return found;
}

const bands = async (serviceId: string) =>
  Object.fromEntries((await row(serviceId)).fitBands.map((x) => [x.band, [x.contacted, x.won]]));

const only = (band: FitBand, contacted: number, won = 0) => ({
  under_60: [0, 0],
  "60_79": [0, 0],
  "80_plus": [0, 0],
  [band]: [contacted, won],
});

describe("won by fit score", () => {
  test("a pitched lead falls in the band of the service's fit current at its latest contact", async () => {
    const id = await lead();
    await fit(id, a, ago(30), 55);
    await move(db, id, "contacted", ago(20), { services: [a] });
    await fit(id, a, ago(10), 85);
    const r = await row(a);
    expect(r.fitBands).toEqual([
      { band: "under_60", contacted: 1, won: 0 },
      { band: "60_79", contacted: 0, won: 0 },
      { band: "80_plus", contacted: 0, won: 0 },
    ]);
  });

  test("the latest contact judges a re-contacted lead", async () => {
    const id = await lead();
    await fit(id, a, ago(30), 55);
    await move(db, id, "contacted", ago(25), { services: [a] });
    await fit(id, a, ago(20), 85);
    await move(db, id, "contacted", ago(10), { services: [a] });
    expect(await bands(a)).toEqual(only("80_plus", 1));
  });

  test("band edges", async () => {
    for (const score of [59, 60, 79, 80]) {
      const id = await lead();
      await fit(id, a, ago(30), score);
      await move(db, id, "contacted", ago(10), { services: [a] });
    }
    expect(await bands(a)).toEqual({ under_60: [1, 0], "60_79": [2, 0], "80_plus": [1, 0] });
  });

  test("a fit made at the contact's instant is current at it", async () => {
    const id = await lead();
    await fit(id, a, ago(30), 55);
    await fit(id, a, ago(10), 85);
    await move(db, id, "contacted", ago(10), { services: [a] });
    expect(await bands(a)).toEqual(only("80_plus", 1));
  });

  test("a flag copy made before the contact is the fit judged", async () => {
    const id = await lead();
    const at = ago(30);
    await fit(id, a, at, 85);
    await fit(id, a, at, 55, { trigger: "signal_flagged", flagged: ["mx:google"] });
    await move(db, id, "contacted", ago(10), { services: [a] });
    expect(await bands(a)).toEqual(only("under_60", 1));
  });

  test("the fit judged is the one inserted last, whatever its date", async () => {
    const id = await lead();
    await fit(id, a, ago(20), 85);
    await fit(id, a, ago(30), 55);
    await move(db, id, "contacted", ago(10), { services: [a] });
    expect(await bands(a)).toEqual(only("under_60", 1));
  });

  test("a fit of another service is not used", async () => {
    const id = await lead();
    await fit(id, b, ago(30), 55);
    await fit(id, a, ago(20), 85);
    await move(db, id, "contacted", ago(10), { services: [b] });
    expect(await bands(b)).toEqual(only("under_60", 1));
  });

  test("a lead pitched with no fit then is in no band", async () => {
    const id = await lead();
    await move(db, id, "contacted", ago(10), { services: [a] });
    await fit(id, a, ago(5), 85);
    const r = await row(a);
    expect(r.contacted).toBe(1);
    expect(await bands(a)).toEqual({ under_60: [0, 0], "60_79": [0, 0], "80_plus": [0, 0] });
  });

  test("a band's won counts leads won with the service selected", async () => {
    const withA = await lead();
    await fit(withA, a, ago(30), 85);
    await move(db, withA, "contacted", ago(20), { services: [a] });
    await move(db, withA, "won", ago(10), { services: [a] });
    const withB = await lead();
    await fit(withB, a, ago(30), 85);
    await move(db, withB, "contacted", ago(20), { services: [a] });
    await move(db, withB, "won", ago(10), { services: [b] });
    expect(await bands(a)).toEqual(only("80_plus", 2, 1));
  });

  test("a lead won and moved back is not won in its band", async () => {
    const id = await lead();
    await fit(id, a, ago(30), 70);
    await move(db, id, "contacted", ago(20), { services: [a] });
    await move(db, id, "won", ago(10), { services: [a] });
    await move(db, id, "talking", ago(5));
    expect(await bands(a)).toEqual(only("60_79", 1));
  });

  test("a service only won or made ready with has every band empty", async () => {
    const id = await lead();
    await fit(id, b, ago(30), 85);
    await move(db, id, "contacted", ago(20), { services: [a] });
    await move(db, id, "won", ago(10), { services: [b] });
    expect(await bands(b)).toEqual({ under_60: [0, 0], "60_79": [0, 0], "80_plus": [0, 0] });
  });

  test("the band's fit is the one the lead page marks as current at contact", async () => {
    const id = await lead();
    const scores: Record<string, number> = {};
    scores[await fit(id, a, ago(40), 50)] = 50;
    scores[await fit(id, a, ago(30), 75)] = 75;
    scores[await fit(id, a, ago(30), 65, { trigger: "signal_flagged" })] = 65;
    scores[await fit(id, a, ago(20), 90)] = 90;
    const contactAt = ago(25);
    await move(db, id, "contacted", contactAt, { services: [a] });
    const marked = [...(await contactedFits(db, id))].find(([, times]) =>
      times.some((t) => t.getTime() === contactAt.getTime()),
    );
    expect(marked).toBeDefined();
    expect(scores[marked?.[0] ?? ""]).toBe(65);
    expect(await bands(a)).toEqual(only("60_79", 1));
  });
});
