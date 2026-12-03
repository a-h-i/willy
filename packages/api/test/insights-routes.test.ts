import { beforeEach, describe, expect, test } from "bun:test";
import { InsightsSchema } from "@willy/shared";
import type { Db } from "../src/db/client";
import { testApp } from "./helpers";
import { seedLead, seedSource } from "./insights-fixtures";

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

  test("an unknown period is invalid_request", async () => {
    const res = await app.request("/insights?period=7d");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });
});
