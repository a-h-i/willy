import { beforeEach, describe, expect, test } from "bun:test";
import { InsightsSchema } from "@willy/shared";
import type { Db } from "../src/db/client";
import { testApp } from "./helpers";
import { move, seedLead, seedService, seedSource } from "./insights-fixtures";

const NOW = new Date("2026-12-20T12:00:00Z");
const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

type App = Awaited<ReturnType<typeof testApp>>["app"];
let app: App;
let db: Db;

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => NOW }));
});

describe("GET /insights", () => {
  test("GET /insights with no period reads the last 90 days", async () => {
    const src = await seedSource(db, "yc");
    await seedLead(db, { domain: "in.example", admittedAt: ago(89), sources: [src] });
    await seedLead(db, { domain: "out.example", admittedAt: ago(91), sources: [src] });
    const res = await app.request("/insights");
    expect(res.status).toBe(200);
    const body = InsightsSchema.parse(await res.json());
    expect(body.sources.map((r) => [r.name, r.admitted])).toEqual([["yc", 1]]);
  });

  test("GET /insights returns sources and services for the period", async () => {
    const src = await seedSource(db, "yc");
    const svc = await seedService(db, "audit", "Audit");
    const recent = await seedLead(db, {
      domain: "in.example",
      admittedAt: ago(20),
      sources: [src],
    });
    await move(db, recent, "contacted", ago(10), { services: [svc] });
    const old = await seedLead(db, { domain: "old.example", admittedAt: ago(60), sources: [src] });
    await move(db, old, "contacted", ago(40), { services: [svc] });
    const res = await app.request("/insights?period=30d");
    expect(res.status).toBe(200);
    const body = InsightsSchema.parse(await res.json());
    expect(body.sources.map((r) => [r.name, r.admitted, r.contacted])).toEqual([["yc", 1, 1]]);
    expect(body.services).toEqual({
      rows: [
        {
          serviceId: svc,
          slug: "audit",
          name: "Audit",
          ready: 0,
          contacted: 1,
          replied: 0,
          talking: 0,
          won: 0,
          wonPitched: 0,
          lost: 0,
          toClose: { days: null, of: 0 },
          fitBands: [
            { band: "under_60", contacted: 0, won: 0 },
            { band: "60_79", contacted: 0, won: 0 },
            { band: "80_plus", contacted: 0, won: 0 },
          ],
        },
      ],
      unlistedWon: 0,
    });
  });

  test("an unknown period is invalid_request", async () => {
    const res = await app.request("/insights?period=7d");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });
});
