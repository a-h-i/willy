import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type Dossier, FitSnapshotSchema, type Service } from "@willy/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, fits, jobs, services, signalFlags } from "../src/db/schema";
import type { Tx } from "../src/jobs/queue";
import { insertFit, resetDb, testDb } from "./helpers";

let db: Db;

const DRIZZLE = join(import.meta.dir, "../drizzle");
const t = new Date("2026-11-20T08:00:00Z");
const MX_KEY = "mx_provider:google";
const TECH_KEY = "tech:rails";
const JOBS_KEY = "job_posting:sre";

const at = (minutes: number) => new Date(t.getTime() + minutes * 60_000);

const MAIL: Service = {
  slug: "mail",
  name: "Mail",
  pitch: "We move your mail.",
  priceNotes: "From 500 a month",
  targetSignals: ["Uses Google mail"],
  disqualifiers: ["Runs its own mail"],
  priorityWeight: 0.5,
  active: true,
  rules: [
    {
      id: "mx-google",
      label: "Uses Google mail",
      kind: "signal",
      filter: 's.type == "mx_provider"',
      test: { op: "exists" },
      effect: { points: 30 },
    },
  ],
  llmThreshold: 25,
};

/** A dossier in the current shape whose company is named `name`. */
function dossier(name: string): Dossier {
  return {
    company: { name, domain: "loman.example", facts: { teamSize: 12 }, sourceFacts: [] },
    signals: [
      {
        ref: "s1",
        key: MX_KEY,
        step: "dns",
        type: "mx_provider",
        value: { provider: "Google" },
        url: "https://loman.example",
        strength: "medium",
        observedAt: "2026-11-19T08:00:00.000Z",
        firstSeenAt: "2026-11-19T08:00:00.000Z",
      },
    ],
    ruleMatches: [{ label: "Uses Google mail", points: 30, signalRefs: ["s1"] }],
    pages: [],
  };
}

/** A dossier as the first qualify_fit jobs sent it. */
const OLDEST_DOSSIER = {
  company: {
    name: "Loman Brothers",
    domain: "loman.example",
    facts: { teamSize: 12, region: "us_canada", isHiring: true, foundedYear: 1949 },
    sourceFacts: [{ source: "hn_hiring", facts: { regions: ["Boston"] } }],
  },
  signals: [
    {
      ref: "s1",
      key: MX_KEY,
      step: "dns",
      type: "mx_provider",
      value: { provider: "Google" },
      url: "https://loman.example",
      strength: "medium",
      observedAt: "2026-11-01T08:00:00.000Z",
      firstSeenAt: "2026-11-01T08:00:00.000Z",
    },
  ],
  ruleMatches: [{ label: "Uses Google mail", points: 30, signalRefs: ["s1"] }],
  pages: [],
};

/** Runs the statements of the fit snapshot migration file. */
async function runMigration(tx: Tx) {
  const file = readdirSync(DRIZZLE).find((f) => f.startsWith("0039_") && f.endsWith(".sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(DRIZZLE, file)).text();
  for (const statement of text.split("--> statement-breakpoint")) {
    await tx.execute(sql.raw(statement));
  }
}

class RolledBack extends Error {}

/** Puts `fits` back in its shape before the migration, runs `body` in that transaction, then rolls it back. */
async function beforeMigration(body: (tx: Tx) => Promise<void>) {
  const run = db.transaction(async (tx) => {
    await tx.execute(sql`DROP INDEX fits_history_idx`);
    await tx.execute(sql`ALTER TABLE fits DROP COLUMN snapshot, DROP COLUMN seq`);
    await body(tx);
    throw new RolledBack();
  });
  await expect(run).rejects.toBeInstanceOf(RolledBack);
}

async function seedCompany(tx: Tx) {
  const [row] = await tx
    .insert(companies)
    .values({ domain: "loman.example", name: "Loman Brothers" })
    .returning({ id: companies.id });
  if (!row) throw new Error("company not created");
  return row.id;
}

async function seedService(tx: Tx) {
  const [row] = await tx
    .insert(services)
    .values({ ...MAIL, activatedAt: t })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

interface Sentence {
  text: string;
  citationKeys: string[];
}

/** Inserts a fit row in the shape before the migration and returns its id. */
async function oldFit(
  tx: Tx,
  companyId: string,
  serviceId: string,
  createdAt: Date,
  over: {
    rationale?: Sentence[];
    disqualifiers?: Sentence[];
    ratings?: { target: string; evidence: string; citationKeys: string[] }[] | null;
    supersededAt?: Date;
  } = {},
) {
  const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
  const [row] = await tx.execute<{ id: string }>(sql`
    INSERT INTO fits (company_id, service_id, score, rationale, disqualifiers, citations, rule_score,
      provider, model, fragments, prompt_version, created_at, superseded_at, ratings)
    VALUES (${companyId}, ${serviceId}, 72,
      ${json(over.rationale ?? [{ text: "Uses Google mail.", citationKeys: [MX_KEY] }])},
      ${json(over.disqualifiers ?? [])}, '[]'::jsonb, 30, 'ollama', 'qwen3:32b',
      ${json(["Be brief."])}, 'qualify-v2', ${createdAt.toISOString()}::timestamptz,
      ${over.supersededAt ? sql`${over.supersededAt.toISOString()}::timestamptz` : sql`NULL`},
      ${over.ratings ? json(over.ratings) : sql`NULL`})
    RETURNING id`);
  if (!row) throw new Error("fit not created");
  return row.id;
}

/** Inserts a done qualify_fit job for the company and service that last changed at `updatedAt`. */
async function doneJob(
  tx: Tx,
  companyId: string,
  serviceId: string,
  updatedAt: Date,
  sent: unknown = dossier("Loman Brothers"),
) {
  const [row] = await tx
    .insert(jobs)
    .values({
      type: "qualify_fit",
      payload: {
        companyId,
        serviceId,
        service: { name: MAIL.name, pitch: MAIL.pitch, targetSignals: [], disqualifiers: [] },
        dossier: sent,
      },
      status: "done",
      maxAttempts: 3,
      createdAt: at(-60),
      updatedAt,
    })
    .returning({ id: jobs.id });
  if (!row) throw new Error("job not created");
  return row.id;
}

async function snapshotsOf(tx: Tx) {
  const rows = await tx.execute<{ id: string; seq: string; snapshot: unknown; created_at: string }>(
    sql`SELECT id, seq, snapshot, created_at FROM fits ORDER BY created_at, id`,
  );
  return [...rows];
}

async function snapshotOf(tx: Tx, id: string) {
  const [row] = await tx.execute<{ snapshot: Record<string, unknown> }>(
    sql`SELECT snapshot FROM fits WHERE id = ${id}`,
  );
  if (!row) throw new Error(`fit ${id} missing`);
  return row.snapshot;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("fit snapshot migration", () => {
  test("a fit with its done job gets that job's dossier and id", async () => {
    await beforeMigration(async (tx) => {
      const loman = await seedCompany(tx);
      const mail = await seedService(tx);
      const fit = await oldFit(tx, loman, mail, t);
      const job = await doneJob(tx, loman, mail, t);
      await doneJob(tx, loman, mail, at(-5), dossier("An earlier dossier"));

      await runMigration(tx);

      expect(await snapshotOf(tx, fit)).toEqual({
        version: 1,
        trigger: "grandfathered",
        jobId: job,
        service: MAIL,
        dossier: dossier("Loman Brothers"),
        ruleResult: null,
        llm: { provider: "ollama", model: "qwen3:32b", fragments: ["Be brief."] },
        lane: "local_llm",
        promptVersion: "qualify-v2",
        promptHash: "grandfathered",
        workerBuild: "grandfathered",
        apiBuild: "grandfathered",
        flagged: [],
      });
    });
  });

  test("two fits of one service each get their own job's dossier", async () => {
    await beforeMigration(async (tx) => {
      const loman = await seedCompany(tx);
      const mail = await seedService(tx);
      const first = await oldFit(tx, loman, mail, t, { supersededAt: at(30) });
      const second = await oldFit(tx, loman, mail, at(30));
      const firstJob = await doneJob(tx, loman, mail, t, dossier("First"));
      const secondJob = await doneJob(tx, loman, mail, at(30), dossier("Second"));

      await runMigration(tx);

      expect(await snapshotOf(tx, first)).toMatchObject({
        jobId: firstJob,
        dossier: dossier("First"),
      });
      expect(await snapshotOf(tx, second)).toMatchObject({
        jobId: secondJob,
        dossier: dossier("Second"),
      });
    });
  });

  test("a fit whose job is gone gets a null dossier and still a valid snapshot", async () => {
    await beforeMigration(async (tx) => {
      const loman = await seedCompany(tx);
      const mail = await seedService(tx);
      const fit = await oldFit(tx, loman, mail, t);

      await runMigration(tx);

      const snapshot = FitSnapshotSchema.parse(await snapshotOf(tx, fit));
      expect(snapshot.jobId).toBeNull();
      expect(snapshot.dossier).toBeNull();
      expect(snapshot.service).toEqual(MAIL);
    });
  });

  test("a job payload in the oldest dossier shape is copied as it is and the snapshot column accepts it", async () => {
    await beforeMigration(async (tx) => {
      const loman = await seedCompany(tx);
      const mail = await seedService(tx);
      const fit = await oldFit(tx, loman, mail, t);
      await doneJob(tx, loman, mail, t, OLDEST_DOSSIER);

      await runMigration(tx);

      expect((await snapshotOf(tx, fit)).dossier).toEqual(OLDEST_DOSSIER);
    });
  });

  test("every grandfathered snapshot with a current-shape dossier parses with FitSnapshotSchema and has trigger, promptHash and both builds grandfathered", async () => {
    await beforeMigration(async (tx) => {
      const loman = await seedCompany(tx);
      const mail = await seedService(tx);
      await oldFit(tx, loman, mail, t, { supersededAt: at(10) });
      await oldFit(tx, loman, mail, at(10), {
        ratings: [{ target: "Uses Google mail", evidence: "strong", citationKeys: [MX_KEY] }],
      });
      await doneJob(tx, loman, mail, at(10));

      await runMigration(tx);

      const rows = await snapshotsOf(tx);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(FitSnapshotSchema.parse(row.snapshot)).toMatchObject({
          trigger: "grandfathered",
          promptHash: "grandfathered",
          workerBuild: "grandfathered",
          apiBuild: "grandfathered",
        });
      }
    });
  });

  test("seq follows created_at for existing fits and new fits continue after the highest", async () => {
    await beforeMigration(async (tx) => {
      const loman = await seedCompany(tx);
      const mail = await seedService(tx);
      const latest = await oldFit(tx, loman, mail, at(20));
      const earliest = await oldFit(tx, loman, mail, t, { supersededAt: at(10) });
      const middle = await oldFit(tx, loman, mail, at(10), { supersededAt: at(20) });

      await runMigration(tx);
      await tx.execute(sql`UPDATE fits SET superseded_at = ${at(30).toISOString()}::timestamptz
        WHERE superseded_at IS NULL`);
      const added = await insertFit(tx, { companyId: loman, serviceId: mail, createdAt: at(30) });

      const seqs = await tx
        .select({ id: fits.id, seq: fits.seq })
        .from(fits)
        .orderBy(asc(fits.seq));
      expect(seqs).toEqual([
        { id: earliest, seq: 1 },
        { id: middle, seq: 2 },
        { id: latest, seq: 3 },
        { id: added.id, seq: 4 },
      ]);
    });
  });

  test("flagged cited keys are listed", async () => {
    await beforeMigration(async (tx) => {
      const loman = await seedCompany(tx);
      const mail = await seedService(tx);
      const cites = {
        rationale: [
          { text: "Uses Google mail.", citationKeys: [MX_KEY, "page:https://loman.example/"] },
        ],
        disqualifiers: [{ text: "Runs Rails.", citationKeys: [TECH_KEY] }],
        ratings: [{ target: "Uses Google mail", evidence: "strong", citationKeys: [MX_KEY] }],
      };
      const superseded = await oldFit(tx, loman, mail, t, { ...cites, supersededAt: at(10) });
      const current = await oldFit(tx, loman, mail, at(10), {
        rationale: [{ text: "Hires SREs.", citationKeys: [JOBS_KEY] }],
      });
      await tx.insert(signalFlags).values([
        { companyId: loman, signalKey: MX_KEY, signalType: "mx_provider" },
        { companyId: loman, signalKey: TECH_KEY, signalType: "tech" },
        { companyId: loman, signalKey: "cdn:cloudflare", signalType: "cdn" },
      ]);

      await runMigration(tx);

      expect(((await snapshotOf(tx, superseded)).flagged as string[]).toSorted()).toEqual(
        [MX_KEY, TECH_KEY].toSorted(),
      );
      expect((await snapshotOf(tx, current)).flagged).toEqual([]);
    });
  });

  test("the migration runs on a database with no fits", async () => {
    await beforeMigration(async (tx) => {
      await runMigration(tx);

      const loman = await seedCompany(tx);
      const mail = await seedService(tx);
      const added = await insertFit(tx, { companyId: loman, serviceId: mail });
      const [row] = await tx.select({ seq: fits.seq }).from(fits).where(eq(fits.id, added.id));
      expect(row?.seq).toBe(1);
    });
  });
});
