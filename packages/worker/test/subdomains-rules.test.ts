import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS } from "@willy/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../api/src/db/client";
import { companies, jobs, ruleResults, services } from "../../api/src/db/schema";
import { enqueueStep } from "../../api/src/flows/enqueue";
import { seedServices, seedStarterRules } from "../../api/src/services/seed";
import { createWorkerToken } from "../../api/src/workers/tokens";
import { claimFor, completeJob, drainReevaluations, resetDb, testDb } from "../../api/test/helpers";
import { enrichSubdomains } from "../src/plugins/enrich/subdomains";
import type { ToolRunner } from "../src/tools/ctx";

let db: Db;
const now = new Date("2026-12-01T10:00:00.000Z");
const DOMAIN = "acme.example";

/** A runner where only app.acme.example resolves and answers from Vercel. */
const run: ToolRunner = async (cmd) => {
  const stdout =
    cmd === "dnsx"
      ? JSON.stringify({ host: `app.${DOMAIN}`, a: ["203.0.113.5"] })
      : cmd === "httpx"
        ? JSON.stringify({ url: `https://app.${DOMAIN}`, header: { x_vercel_id: "fra1::a" } })
        : "";
  return { stdout, stderr: "", code: 0 };
};

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("subdomains step to seeded rules", () => {
  test("a probed app host's hosting from the subdomains step scores the seeded managed-hosting rule", async () => {
    await seedServices(db);
    await seedStarterRules(db);
    const [acme] = await db.insert(companies).values({ domain: DOMAIN, name: "Acme" }).returning();
    if (!acme) throw new Error("company not created");
    const result = await enrichSubdomains(
      { domain: DOMAIN },
      { run, signal: new AbortController().signal, log: () => {} },
    );
    await db.transaction((tx) =>
      enqueueStep(tx, acme, "enrich_subdomains", "enrich_subdomains", { domain: DOMAIN }, now),
    );
    const workerId = (await createWorkerToken(db, "w1")).id;
    const [job] = await claimFor(db, workerId, [...JOBS.enrich_subdomains.requires], 1, 60, {
      now,
    });
    if (!job) throw new Error("subdomains step not claimed");
    expect(await completeJob(db, job, result, { now })).toBe("ok");
    await drainReevaluations(db, now);

    const [row] = await db
      .select({ matches: ruleResults.matches })
      .from(ruleResults)
      .innerJoin(services, eq(services.id, ruleResults.serviceId))
      .where(and(eq(ruleResults.companyId, acme.id), eq(services.slug, "own-your-stack")));
    expect(row?.matches.map((m) => m.ruleId)).toContain("managed-hosting");
    expect((await db.select().from(jobs).where(eq(jobs.id, job.id)))[0]?.status).toBe("done");
  });
});
