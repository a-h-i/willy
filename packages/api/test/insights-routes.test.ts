import { beforeEach, describe, expect, test } from "bun:test";
import { InsightsSchema, SignalsSectionSchema } from "@willy/shared";
import type { Db } from "../src/db/client";
import { testApp } from "./helpers";
import { move, seedLead, seedService, seedSignal, seedSource } from "./insights-fixtures";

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

describe("GET /insights/signals", () => {
  async function seedPitched(serviceIds: string[]) {
    for (const [i, serviceId] of serviceIds.entries()) {
      const id = await seedLead(db, { domain: `lead-${i}.example`, admittedAt: ago(60) });
      await move(db, id, "contacted", ago(10), { services: [serviceId] });
      await seedSignal(
        db,
        id,
        { type: "hosting", value: { provider: "AWS", host: "acme.example" } },
        ago(20),
      );
    }
  }

  test("GET /insights/signals without a service reads All", async () => {
    const audit = await seedService(db, "audit", "Audit");
    const build = await seedService(db, "build", "Build");
    await seedPitched([audit, audit, audit, build]);
    const res = await app.request("/insights/signals");
    expect(res.status).toBe(200);
    const body = SignalsSectionSchema.parse(await res.json());
    expect(body.base).toBe(4);
    expect(body.rows.map((r) => [r.feature, r.leads])).toEqual([["hosting:aws", 4]]);
    const filtered = await app.request("/insights/signals?period=30d&service=audit");
    expect(filtered.status).toBe(200);
    expect(SignalsSectionSchema.parse(await filtered.json()).base).toBe(3);
  });

  test("an unknown service is not_found", async () => {
    const res = await app.request("/insights/signals?service=nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("a malformed service or period is invalid_request", async () => {
    for (const query of ["service=Not%20a%20slug", "period=7d"]) {
      const res = await app.request(`/insights/signals?${query}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_request" });
    }
  });
});
