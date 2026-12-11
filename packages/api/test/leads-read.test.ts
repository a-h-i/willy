import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companySightings,
  leadEntries,
  leads,
  leadTransitionServices,
  leadTransitions,
  pipelines,
  services,
} from "../src/db/schema";
import { getLead } from "../src/leads/read";
import { ACTIVATED, resetDb, seedUser, testDb } from "./helpers";

let db: Db;
const now = new Date("2026-12-01T10:00:00Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);

async function company(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, status: "new", statusAt: daysAgo(40) });
  return row;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("getLead", () => {
  test("a lead contacted 30 days ago with an entry yesterday is not probably cold; without it, it is", async () => {
    const user = await seedUser(db);
    const warm = await company("warm.example");
    const cold = await company("cold.example");
    for (const c of [warm, cold]) {
      await db
        .update(leads)
        .set({ status: "contacted", statusAt: daysAgo(30), userActedAt: daysAgo(30) })
        .where(eq(leads.companyId, c.id));
    }
    await db
      .insert(leadEntries)
      .values({ companyId: warm.id, userId: user.id, text: "Called back.", createdAt: daysAgo(1) });
    await db
      .update(leads)
      .set({ lastEntryAt: daysAgo(1) })
      .where(eq(leads.companyId, warm.id));
    expect((await getLead(db, warm.id, now))?.probablyCold).toBe(false);
    expect((await getLead(db, cold.id, now))?.probablyCold).toBe(true);
  });

  test("is null for an unknown company", async () => {
    expect(await getLead(db, crypto.randomUUID(), now)).toBeNull();
  });

  test("shows the company with the pipelines that found it, the lead's status and the services of its latest contact", async () => {
    const c = await company("loman.example");
    const [pipeline] = await db.insert(pipelines).values({ name: "YC" }).returning();
    if (!pipeline) throw new Error("pipeline not created");
    await db.insert(companySightings).values({
      companyId: c.id,
      pipelineId: pipeline.id,
      sourceUrl: "https://loman.example",
      firstSeenAt: daysAgo(3),
    });
    const [service] = await db
      .insert(services)
      .values({ slug: "pentest", name: "Pentest", pitch: "", ...ACTIVATED })
      .returning();
    if (!service) throw new Error("service not created");
    const [move] = await db
      .insert(leadTransitions)
      .values({
        companyId: c.id,
        fromStatus: "ready",
        toStatus: "contacted",
        actor: "user",
        at: daysAgo(2),
      })
      .returning();
    if (!move) throw new Error("transition not created");
    await db
      .insert(leadTransitionServices)
      .values({ transitionId: move.id, serviceId: service.id, serviceName: "Pentest" });
    await db
      .update(leads)
      .set({ status: "contacted", statusAt: daysAgo(2) })
      .where(eq(leads.companyId, c.id));

    expect(await getLead(db, c.id, now)).toMatchObject({
      company: {
        id: c.id,
        domain: "loman.example",
        foundBy: [
          {
            pipelineId: pipeline.id,
            name: "YC",
            sourceUrl: "https://loman.example",
            firstSeenAt: daysAgo(3).toISOString(),
          },
        ],
      },
      status: "contacted",
      statusAt: daysAgo(2).toISOString(),
      prospect: false,
      userActed: false,
      pitched: [{ slug: "pentest", name: "Pentest" }],
    });
  });
});
