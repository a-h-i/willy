import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { JOBS } from "@willy/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, flowResults, jobs, leads, reevaluations, signals } from "../src/db/schema";
import { complete, enqueue, type Tx } from "../src/jobs/queue";
import { createWorkerToken } from "../src/workers/tokens";
import { applierOf, claimFor, resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const t = new Date("2026-11-20T08:00:00.000Z");

/** Runs the statements of the enrich flow migration file. */
async function runMigration(tx: Tx) {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_enrich_flow.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await tx.execute(sql.raw(statement));
  }
}

class RolledBack extends Error {}

/** Puts `companies.site_data` back, runs `body` in that transaction, then rolls it back. */
async function beforeMigration(body: (tx: Tx) => Promise<void>) {
  const run = db.transaction(async (tx) => {
    await tx.execute(sql`ALTER TABLE companies ADD COLUMN site_data jsonb`);
    await body(tx);
    throw new RolledBack();
  });
  await expect(run).rejects.toBeInstanceOf(RolledBack);
}

async function createCompany(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  return row;
}

/** Queues an enrich job the way the old chain did, keyed `enrich:<step>:<domain>` without node or company. */
function oldJob(type: "enrich_dns" | "enrich_jobs", domain: string) {
  const payload =
    type === "enrich_dns" ? { domain } : { domain, name: domain, careersLinks: [] as string[] };
  return enqueue(db, type, payload, {
    now: t,
    idempotencyKey: `enrich:${type.replace("enrich_", "")}:${domain}`,
  });
}

async function jobRow(tx: Tx, id: string) {
  const [row] = await tx.select().from(jobs).where(eq(jobs.id, id));
  if (!row) throw new Error("job gone");
  return row;
}

async function addSignal(companyId: string) {
  await db.insert(signals).values({
    companyId,
    step: "dns",
    type: "mx_provider",
    value: { provider: "Google" },
    url: "https://loman.example",
    strength: "medium",
    observedAt: t,
    key: "mx_provider:google",
  });
}

async function addLead(companyId: string, rulesEvaluatedAt: Date | null) {
  await db.insert(leads).values({ companyId, status: "new", statusAt: t, rulesEvaluatedAt });
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("enrich flow migration: jobs in flight", () => {
  test("a queued enrich_jobs job is retagged with node, company and flow key", async () => {
    const loman = await createCompany("loman.example");
    const { id } = await oldJob("enrich_jobs", "loman.example");

    await beforeMigration(async (tx) => {
      await runMigration(tx);

      const row = await jobRow(tx, id);
      expect(row).toMatchObject({
        status: "queued",
        flowNode: "enrich_jobs",
        companyId: loman.id,
        idempotencyKey: "flow:enrich_jobs:loman.example",
      });
    });
  });

  test("a job leased before the migration keeps its lease and lands through applyStep after it", async () => {
    const loman = await createCompany("loman.example");
    const { id } = await oldJob("enrich_dns", "loman.example");
    const workerId = (await createWorkerToken(db, "w1")).id;
    const [leased] = await claimFor(db, workerId, [...JOBS.enrich_dns.requires], 1, 600, {
      now: t,
    });
    if (!leased) throw new Error("job not claimed");

    await beforeMigration(async (tx) => {
      await runMigration(tx);
      const row = await jobRow(tx, id);
      expect(row).toMatchObject({ status: "leased", leaseToken: leased.leaseToken });

      const signal = {
        step: "dns",
        type: "mx_provider",
        value: { provider: "Google" },
        url: "https://loman.example",
        strength: "medium",
        observedAt: t.toISOString(),
      };
      const outcome = await complete(
        tx,
        id,
        leased.leaseToken,
        { signals: [signal] },
        applierOf("enrich_dns"),
        { now: t },
      );

      expect(outcome).toBe("ok");
      const stored = await tx.select().from(signals).where(eq(signals.companyId, loman.id));
      expect(stored.map((s) => [s.key, s.jobId])).toEqual([["mx_provider:google", id]]);
      const [mark] = await tx
        .select()
        .from(reevaluations)
        .where(eq(reevaluations.companyId, loman.id));
      expect(mark).toMatchObject({ requested: 1, evidenceAt: t });
    });
  });

  test("a job whose company is gone is left as it is", async () => {
    const { id } = await oldJob("enrich_dns", "gone.example");

    await beforeMigration(async (tx) => {
      await runMigration(tx);

      expect(await jobRow(tx, id)).toMatchObject({
        status: "queued",
        flowNode: null,
        companyId: null,
        idempotencyKey: "enrich:dns:gone.example",
      });
    });
  });

  test("done and failed jobs keep their keys", async () => {
    await createCompany("loman.example");
    const done = await oldJob("enrich_dns", "loman.example");
    await db.update(jobs).set({ status: "done" }).where(eq(jobs.id, done.id));
    const failed = await oldJob("enrich_dns", "loman.example");
    await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, failed.id));

    await beforeMigration(async (tx) => {
      await runMigration(tx);

      const rows = await tx
        .select({ key: jobs.idempotencyKey, node: jobs.flowNode, companyId: jobs.companyId })
        .from(jobs)
        .orderBy(asc(jobs.status));
      expect(rows).toEqual([
        { key: "enrich:dns:loman.example", node: null, companyId: null },
        { key: "enrich:dns:loman.example", node: null, companyId: null },
      ]);
    });
  });
});

describe("enrich flow migration: marks", () => {
  test("a company with signals and a lead never evaluated starts with a mark; an evaluated one does not", async () => {
    const loman = await createCompany("loman.example");
    const biff = await createCompany("biff.example");
    const happy = await createCompany("happy.example");
    const charley = await createCompany("charley.example");
    for (const c of [loman, biff, happy]) await addSignal(c.id);
    await addLead(loman.id, null);
    await addLead(biff.id, t);
    await addLead(charley.id, null);

    await beforeMigration(async (tx) => {
      await runMigration(tx);

      const marks = await tx
        .select({
          companyId: reevaluations.companyId,
          requested: reevaluations.requested,
          done: reevaluations.done,
        })
        .from(reevaluations);
      expect(marks.sort((a, b) => a.companyId.localeCompare(b.companyId))).toEqual(
        [
          { companyId: loman.id, requested: 1, done: 0 },
          { companyId: happy.id, requested: 1, done: 0 },
        ].sort((a, b) => a.companyId.localeCompare(b.companyId)),
      );
    });
  });

  test("a seeded company already outstanding keeps its requested_at", async () => {
    const loman = await createCompany("loman.example");
    const biff = await createCompany("biff.example");
    for (const c of [loman, biff]) {
      await addSignal(c.id);
      await addLead(c.id, null);
    }
    await db.insert(reevaluations).values([
      { companyId: loman.id, requested: 2, done: 1, requestedAt: t },
      { companyId: biff.id, requested: 2, done: 2, requestedAt: t },
    ]);

    await beforeMigration(async (tx) => {
      await runMigration(tx);

      const [lomanMark] = await tx
        .select()
        .from(reevaluations)
        .where(eq(reevaluations.companyId, loman.id));
      expect(lomanMark).toEqual(expect.objectContaining({ requested: 3, done: 1, requestedAt: t }));
      const [biffMark] = await tx
        .select()
        .from(reevaluations)
        .where(eq(reevaluations.companyId, biff.id));
      expect(biffMark).toMatchObject({ requested: 3, done: 2 });
      expect(biffMark?.requestedAt).not.toEqual(t);
    });
  });
});

describe("enrich flow migration: site rows", () => {
  test("an existing site row gains the feeds; site_data without a site row becomes one with no findings", async () => {
    const loman = await createCompany("loman.example");
    const biff = await createCompany("biff.example");
    const finding = {
      kind: "founded",
      value: { year: 2019 },
      sources: [{ url: "https://loman.example/about" }],
      jobId: null,
    };
    await db.insert(flowResults).values({
      companyId: loman.id,
      node: "site",
      data: { findings: [finding] },
      jobId: null,
      landedAt: t,
    });

    await beforeMigration(async (tx) => {
      const siteData = (feeds: string[]) =>
        JSON.stringify({ orgData: [{ url: "https://x.example", founders: [] }], feeds });
      await tx.execute(
        sql`UPDATE companies SET site_data = ${siteData(["https://loman.example/feed"])}::jsonb WHERE id = ${loman.id}`,
      );
      await tx.execute(
        sql`UPDATE companies SET site_data = ${siteData(["https://biff.example/rss"])}::jsonb WHERE id = ${biff.id}`,
      );

      await runMigration(tx);

      const rows = await tx
        .select({
          companyId: flowResults.companyId,
          data: flowResults.data,
          landedAt: flowResults.landedAt,
        })
        .from(flowResults)
        .where(eq(flowResults.node, "site"));
      const byCompany = new Map(rows.map((r) => [r.companyId, r]));
      expect(byCompany.get(loman.id)).toEqual({
        companyId: loman.id,
        data: { findings: [finding], feeds: ["https://loman.example/feed"] },
        landedAt: t,
      });
      expect(byCompany.get(biff.id)?.data).toEqual({
        findings: [],
        feeds: ["https://biff.example/rss"],
      });
      const [column] = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM information_schema.columns
          WHERE table_name = 'companies' AND column_name = 'site_data'`,
      );
      expect(column?.n).toBe(0);
    });
  });

  test("site_data with no feeds key gives feeds []", async () => {
    const loman = await createCompany("loman.example");

    await beforeMigration(async (tx) => {
      await tx.execute(
        sql`UPDATE companies SET site_data = '{"orgData": []}'::jsonb WHERE id = ${loman.id}`,
      );

      await runMigration(tx);

      const [row] = await tx
        .select({ data: flowResults.data, landedAt: flowResults.landedAt })
        .from(flowResults)
        .where(eq(flowResults.companyId, loman.id));
      expect(row?.data).toEqual({ findings: [], feeds: [] });
      expect(row?.landedAt).not.toBeNull();
    });
  });
});
