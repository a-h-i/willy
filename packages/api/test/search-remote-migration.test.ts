import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type DossierSignal,
  FitSnapshotSchema,
  JOBS,
  type Signal,
  SignalSchema,
  signalKey,
} from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { type CitationSnapshot, fits, jobs, services } from "../src/db/schema";
import type { Tx } from "../src/jobs/queue";
import { snapshotView } from "../src/leads/fit-history";
import { createWorkerToken } from "../src/workers/tokens";
import { ACTIVATED, insertFit, resetDb, sessionFor, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const KEY = "flow:search-gemini:loman.example";
const LEASE = "4f5c2a8e-9b1d-4c3e-8a7f-2d6e1b0c9a54";

/** Runs the statements of the search_remote_node migration file. */
async function runMigration(tx: Tx) {
  const file = readdirSync(DRIZZLE).find((f) => f.endsWith("_search_remote_node.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await tx.execute(sql.raw(statement));
  }
}

class RolledBack extends Error {}

/** Runs `body` in a transaction, then rolls it back. */
async function rolledBack(body: (tx: Tx) => Promise<void>) {
  const run = db.transaction(async (tx) => {
    await body(tx);
    throw new RolledBack();
  });
  await expect(run).rejects.toBeInstanceOf(RolledBack);
}

/** Seeds Loman's search-gemini and search-local rows as they stood before the rename. */
async function seed(tx: Tx, sessionId: string) {
  const [company] = await tx.execute<{ id: string }>(sql`
    INSERT INTO companies (domain, name) VALUES ('loman.example', 'Loman Brothers') RETURNING id`);
  const id = company?.id as string;
  await tx.execute(sql`
    INSERT INTO jobs (type, payload, status, max_attempts, idempotency_key, flow_node, company_id, lease_token, leased_by_session)
    VALUES
      ('llm_extract', '{}', 'queued', 3, ${KEY}, 'search-gemini', ${id}, NULL, NULL),
      ('llm_extract', '{}', 'leased', 3, ${`${KEY}:leased`}, 'search-gemini', ${id}, ${LEASE}, ${sessionId}),
      ('llm_extract', '{}', 'done', 3, ${KEY}, 'search-gemini', ${id}, NULL, NULL),
      ('llm_extract', '{}', 'queued', 3, 'flow:search-local:loman.example', 'search-local', ${id}, NULL, NULL)`);
  await tx.execute(sql`
    INSERT INTO flow_results (company_id, node, data, landed_at)
    VALUES (${id}, 'search-gemini', '{"findings":[]}', now()), (${id}, 'search-local', '{"findings":[]}', now())`);
  const fact = (type: string, value: object) =>
    sql`(${id}, 'facts', ${type}, ${JSON.stringify(value)}::jsonb, 'https://loman.example', 'medium')`;
  await tx.execute(sql`
    INSERT INTO signals (company_id, step, type, value, url, strength)
    VALUES
      ${fact("team_size", { count: 45, provider: "search-gemini", sources: ["https://news.example"] })},
      ${fact("leader", { name: "Willy Loman", role: "founder", provider: "search-gemini", sources: ["https://news.example"] })},
      ${fact("founded", { year: 1949, provider: "search-local", sources: ["https://loman.example"] })}`);
}

async function snapshot(tx: Tx) {
  const jobRows = await tx.execute<Record<string, unknown>>(sql`
    SELECT status, flow_node, idempotency_key, lease_token, leased_by_session
    FROM jobs ORDER BY created_at, status, flow_node`);
  const results = await tx.execute<{ node: string }>(
    sql`SELECT node FROM flow_results ORDER BY node`,
  );
  const facts = await tx.execute<{ type: string; value: { provider: string } }>(
    sql`SELECT type, value, step, url, strength, observed_at AS "observedAt" FROM signals ORDER BY type`,
  );
  const fitRows = await tx.execute(sql`SELECT snapshot, citations FROM fits ORDER BY id`);
  const fitPayloads = await tx.execute(
    sql`SELECT payload FROM jobs WHERE type = 'qualify_fit' ORDER BY status`,
  );
  return {
    jobs: [...jobRows],
    results: results.map((r) => r.node),
    facts: [...facts],
    fits: [...fitRows],
    fitPayloads: [...fitPayloads],
  };
}

const OBSERVED = "2026-12-01T10:00:00.000Z";
const SOURCES = ["https://news.example/loman"];
const TEAM: Signal = {
  type: "team_size",
  step: "facts",
  url: SOURCES[0] as string,
  observedAt: OBSERVED,
  strength: "medium",
  value: { count: 45, provider: "search-remote", sources: SOURCES },
};
const LEADER: Signal = {
  type: "leader",
  step: "facts",
  url: SOURCES[0] as string,
  observedAt: OBSERVED,
  strength: "medium",
  value: { name: "Willy Loman", role: "founder", provider: "search-remote", sources: SOURCES },
};

const dossierSignal = (s: Signal, ref: string): DossierSignal => ({
  ...s,
  ref,
  key: signalKey(s),
  firstSeenAt: OBSERVED,
});

const DOSSIER = {
  company: { name: "Loman Brothers", domain: "loman.example", facts: {}, sourceFacts: [] },
  signals: [dossierSignal(TEAM, "s1"), dossierSignal(LEADER, "s2")],
  ruleMatches: [],
  pages: [],
};

const citation = (s: Signal): CitationSnapshot => ({
  source: "signal",
  key: signalKey(s),
  type: s.type,
  step: s.step,
  strength: s.strength,
  value: s.value,
  url: s.url,
  observedAt: s.observedAt,
  firstSeenAt: OBSERVED,
});

/** Rewrites every search-remote in these JSON columns of the rows back to search-gemini, the shape stored before the rename. */
const toOldName = (column: string) =>
  sql.raw(`replace(${column}::text, '"search-remote"', '"search-gemini"')::jsonb`);

/** A fit citing Loman's team size, with team size and leader in its dossier, and a queued and a leased fit job carrying that dossier, all stored under the old name. */
async function seedFits(tx: Tx, companyId: string, sessionId: string) {
  const [service] = await tx
    .insert(services)
    .values({
      slug: "mail",
      name: "Mail",
      pitch: "p",
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      priorityWeight: 1,
      rules: [],
      llmThreshold: 25,
      ...ACTIVATED,
    })
    .returning({ id: services.id });
  const serviceId = service?.id as string;
  const fit = await insertFit(
    tx,
    {
      companyId,
      serviceId,
      rationale: [
        { text: "45 people.", citationKeys: [signalKey(TEAM)] },
        { text: "Founder-led.", citationKeys: [signalKey(LEADER)] },
      ],
      citations: [citation(TEAM)],
    },
    { dossier: DOSSIER },
  );
  await tx
    .update(fits)
    .set({ snapshot: toOldName("snapshot"), citations: toOldName("citations") })
    .where(eq(fits.id, fit.id));
  const payload = {
    companyId,
    serviceId,
    service: { name: "Mail", pitch: "p", targetSignals: [], disqualifiers: [] },
    dossier: DOSSIER,
  };
  await tx.insert(jobs).values([
    { type: "qualify_fit", payload, status: "queued", maxAttempts: 3 },
    {
      type: "qualify_fit",
      payload,
      status: "leased",
      maxAttempts: 3,
      leaseToken: LEASE,
      leasedBySession: sessionId,
    },
  ]);
  await tx
    .update(jobs)
    .set({ payload: toOldName("payload") })
    .where(eq(jobs.type, "qualify_fit"));
  return fit.id;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("search_remote_node migration", () => {
  test("the migration renames search-gemini in jobs, their idempotency keys, flow results and fact signals and leaves other nodes alone", async () => {
    const worker = (await createWorkerToken(db, "w1")).id;
    const session = await sessionFor(db, worker, ["llm:gemini:gemini-test-flash"]);
    await rolledBack(async (tx) => {
      await seed(tx, session.id);

      await runMigration(tx);

      const after = await snapshot(tx);
      expect(after.jobs).toEqual([
        {
          status: "done",
          flow_node: "search-remote",
          idempotency_key: "flow:search-remote:loman.example",
          lease_token: null,
          leased_by_session: null,
        },
        {
          status: "leased",
          flow_node: "search-remote",
          idempotency_key: "flow:search-remote:loman.example:leased",
          lease_token: LEASE,
          leased_by_session: session.id,
        },
        {
          status: "queued",
          flow_node: "search-local",
          idempotency_key: "flow:search-local:loman.example",
          lease_token: null,
          leased_by_session: null,
        },
        {
          status: "queued",
          flow_node: "search-remote",
          idempotency_key: "flow:search-remote:loman.example",
          lease_token: null,
          leased_by_session: null,
        },
      ]);
      expect(after.results).toEqual(["search-local", "search-remote"]);
      expect(after.facts.map((f) => [f.type, f.value.provider])).toEqual([
        ["founded", "search-local"],
        ["leader", "search-remote"],
        ["team_size", "search-remote"],
      ]);
      for (const fact of after.facts) {
        const row = fact as unknown as { observedAt: string };
        const parsed = SignalSchema.safeParse({
          ...fact,
          observedAt: new Date(row.observedAt).toISOString(),
        });
        expect(parsed.success).toBe(true);
      }
    });
  });

  test("fits and fit jobs stored with a search-gemini fact parse again and the fit history shows its evidence", async () => {
    const worker = (await createWorkerToken(db, "w1")).id;
    const session = await sessionFor(db, worker, ["llm:gemini:gemini-test-flash"]);
    await rolledBack(async (tx) => {
      const [company] = await tx.execute<{ id: string }>(sql`
        INSERT INTO companies (domain, name) VALUES ('loman.example', 'Loman Brothers') RETURNING id`);
      const fitId = await seedFits(tx, company?.id as string, session.id);
      const [old] = await tx.select().from(fits).where(eq(fits.id, fitId));
      expect(FitSnapshotSchema.safeParse(old?.snapshot).success).toBe(false);

      await runMigration(tx);

      const [fit] = await tx.select().from(fits).where(eq(fits.id, fitId));
      if (!fit) throw new Error("fit vanished");
      expect(FitSnapshotSchema.safeParse(fit.snapshot).success).toBe(true);
      const view = snapshotView(fit);
      expect(
        view.rationale.map((r) => r.citations.map((c) => c.source === "signal" && c.signal)),
      ).toEqual([[TEAM], [LEADER]]);
      const fitJobs = await tx
        .select()
        .from(jobs)
        .where(eq(jobs.type, "qualify_fit"))
        .orderBy(jobs.status);
      expect(fitJobs.map((j) => [j.status, j.leaseToken, j.leasedBySession])).toEqual([
        ["leased", LEASE, session.id],
        ["queued", null, null],
      ]);
      for (const job of fitJobs) {
        expect(JOBS.qualify_fit.payload.parse(job.payload).dossier).toEqual(DOSSIER);
      }
    });
  });

  test("running the migration twice changes nothing more", async () => {
    const worker = (await createWorkerToken(db, "w1")).id;
    const session = await sessionFor(db, worker, ["llm:gemini:gemini-test-flash"]);
    await rolledBack(async (tx) => {
      await seed(tx, session.id);
      const [company] = await tx.execute<{ id: string }>(sql`SELECT id FROM companies`);
      await seedFits(tx, company?.id as string, session.id);
      await runMigration(tx);
      const once = await snapshot(tx);
      expect(once.fits).toHaveLength(1);
      expect(once.fitPayloads).toHaveLength(2);
      await runMigration(tx);
      expect(await snapshot(tx)).toEqual(once);
    });
  });
});
