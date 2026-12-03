import { beforeEach, describe, expect, test } from "bun:test";
import type { CloudProvider, Rule } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, sql } from "drizzle-orm";
import { mergeCloud } from "../src/cloud/match";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import {
  cloudRangeState,
  cloudRanges,
  companies,
  companyAddresses,
  fits,
  jobs,
  leads,
  reevaluations,
  services,
  signals,
} from "../src/db/schema";
import { enqueueOnce } from "../src/jobs/queue";
import { ensureLead } from "../src/leads/lifecycle";
import { sweepSettledFits } from "../src/qualify/sweep";
import { requestReevaluation } from "../src/reevaluation/mark";
import { PASS_STEPS, reevaluateCompany } from "../src/reevaluation/pass";
import { tick } from "../src/scheduler";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  captureLogs,
  claimFor,
  completeJob,
  drainReevaluations,
  heldTransaction,
  insertFit,
  lockWaits,
  resetDb,
  testDb,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-03T10:00:00Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const at = (offsetMs: number) => new Date(t.getTime() + offsetMs);

type Range = { prefix: string; region: string; service: string };

const AWS_V1: Range[] = [
  { prefix: "3.120.0.0/14", region: "eu-central-1", service: "AMAZON" },
  { prefix: "52.46.0.0/18", region: "GLOBAL", service: "AMAZON" },
];
const AWS_V2: Range[] = [
  { prefix: "3.8.0.0/14", region: "eu-west-2", service: "AMAZON" },
  { prefix: "3.28.0.0/15", region: "me-central-1", service: "AMAZON" },
  { prefix: "2a05:d014::/36", region: "eu-central-1", service: "AMAZON" },
  { prefix: "52.94.76.0/22", region: "us-east-1", service: "AMAZON" },
  { prefix: "52.94.80.0/22", region: "atlantis-1", service: "AMAZON" },
];
const AZURE: Range[] = [{ prefix: "13.69.0.0/17", region: "westeurope", service: "AzureCloud" }];

async function claim(provider: CloudProvider, now: Date) {
  await enqueueOnce(db, "cloud_ranges", { provider }, { now });
  const [job] = await claimFor(db, workerId, ["net", "job:cloud_ranges"], 1, 60, { now });
  if (!job) throw new Error("no cloud_ranges job claimed");
  return job;
}

async function refresh(
  provider: CloudProvider,
  version: string,
  ranges: Range[],
  now: Date,
  opts: Parameters<typeof completeJob>[3] = { now },
) {
  const job = await claim(provider, now);
  expect(await completeJob(db, job, { provider, version, ranges }, opts)).toBe("ok");
  return job.id;
}

const rowsOf = (provider: CloudProvider) =>
  db
    .select({
      prefix: cloudRanges.prefix,
      region: cloudRanges.region,
      area: cloudRanges.area,
      service: cloudRanges.service,
    })
    .from(cloudRanges)
    .where(eq(cloudRanges.provider, provider))
    .orderBy(asc(cloudRanges.prefix));

const stateOf = async (provider: CloudProvider) => {
  const [row] = await db
    .select()
    .from(cloudRangeState)
    .where(eq(cloudRangeState.provider, provider));
  return row;
};

const queuedProviders = async () =>
  (
    await db
      .select({ provider: sql<string>`${jobs.payload}->>'provider'` })
      .from(jobs)
      .where(and(eq(jobs.type, "cloud_ranges"), eq(jobs.status, "queued")))
      .orderBy(sql`${jobs.payload}->>'provider'`)
  ).map((r) => r.provider);

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("applyCloudRanges", () => {
  test("a new version replaces the provider's ranges with their areas", async () => {
    await refresh("azure", "428", AZURE, t);
    await refresh("aws", "101", AWS_V1, t);
    const { logger, records } = captureLogs("info");

    const jobId = await refresh("aws", "102", AWS_V2, at(HOUR_MS), { now: at(HOUR_MS), logger });

    expect(await rowsOf("aws")).toEqual([
      { prefix: "3.8.0.0/14", region: "eu-west-2", area: "UK", service: "AMAZON" },
      { prefix: "3.28.0.0/15", region: "me-central-1", area: "GCC", service: "AMAZON" },
      { prefix: "52.94.76.0/22", region: "us-east-1", area: "US", service: "AMAZON" },
      { prefix: "52.94.80.0/22", region: "atlantis-1", area: "other", service: "AMAZON" },
      { prefix: "2a05:d014::/36", region: "eu-central-1", area: "EU", service: "AMAZON" },
    ]);
    expect(await rowsOf("azure")).toEqual([
      { prefix: "13.69.0.0/17", region: "westeurope", area: "EU", service: "AzureCloud" },
    ]);
    expect(await stateOf("aws")).toEqual({
      provider: "aws",
      version: "102",
      checkedAt: at(HOUR_MS),
      changedAt: at(HOUR_MS),
    });
    const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.status).toBe("done");
    expect(job?.result).toBeNull();
    const refreshed = records().filter((r) => r.msg === "cloud ranges refreshed");
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toMatchObject({ provider: "aws", outcome: "changed", ranges: 5 });
  });

  test("an edge region is stored with area edge", async () => {
    await refresh("aws", "101", AWS_V1, t);

    expect((await rowsOf("aws")).map((r) => [r.region, r.area])).toEqual([
      ["eu-central-1", "EU"],
      ["GLOBAL", "edge"],
    ]);
  });

  test("the same version writes only checked_at", async () => {
    await refresh("aws", "101", AWS_V1, t);

    await refresh("aws", "101", AWS_V2, at(DAY_MS));

    expect((await rowsOf("aws")).map((r) => r.prefix)).toEqual(["3.120.0.0/14", "52.46.0.0/18"]);
    expect(await stateOf("aws")).toEqual({
      provider: "aws",
      version: "101",
      checkedAt: at(DAY_MS),
      changedAt: t,
    });
  });

  test("an older version never replaces a newer one", async () => {
    await refresh("aws", "102", AWS_V2, t);

    await refresh("aws", "101", AWS_V1, at(DAY_MS));

    expect(await rowsOf("aws")).toHaveLength(AWS_V2.length);
    expect(await stateOf("aws")).toEqual({
      provider: "aws",
      version: "102",
      checkedAt: at(DAY_MS),
      changedAt: t,
    });
  });

  test("two refreshes of one provider landing at once leave one set of rows", async () => {
    await refresh("aws", "100", AWS_V1, t);
    const first = await claim("aws", t);
    const second = await claim("aws", t);
    let arrived = 0;
    let release: () => void = () => {};
    const bothIn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforeApply = async () => {
      arrived += 1;
      if (arrived === 2) release();
      await bothIn;
    };

    const outcomes = await Promise.all([
      completeJob(
        db,
        first,
        { provider: "aws", version: "101", ranges: AWS_V2 },
        { now: t, beforeApply },
      ),
      completeJob(
        db,
        second,
        { provider: "aws", version: "102", ranges: AWS_V2 },
        { now: t, beforeApply },
      ),
    ]);

    expect(outcomes).toEqual(["ok", "ok"]);
    expect(await rowsOf("aws")).toHaveLength(AWS_V2.length);
    expect(await db.select().from(cloudRangeState)).toHaveLength(1);
  });
});

describe("re-matching on a refresh", () => {
  const BEFORE: Range[] = [
    { prefix: "3.120.0.0/16", region: "eu-central-1", service: "AMAZON" },
    { prefix: "3.200.0.0/16", region: "eu-west-2", service: "AMAZON" },
    { prefix: "52.46.0.0/18", region: "GLOBAL", service: "AMAZON" },
  ];
  const AFTER: Range[] = [
    { prefix: "3.120.0.0/16", region: "eu-west-1", service: "AMAZON" },
    { prefix: "3.201.0.0/16", region: "us-east-1", service: "AMAZON" },
    { prefix: "52.46.0.0/18", region: "GLOBAL", service: "AMAZON" },
  ];
  const ON_CLOUD: Rule = {
    id: "on-cloud",
    label: "On a public cloud",
    kind: "signal",
    filter: 's.type == "cloud_host"',
    test: { op: "exists" },
    effect: { points: 30 },
  };

  /** A prospect at `<name>.example` resolving to `ip`, checked for fits at `t` after its cloud signals were merged. */
  async function hosted(name: string, ip: string | null) {
    const domain = `${name}.example`;
    const [company] = await db.insert(companies).values({ domain, name }).returning();
    if (!company) throw new Error("company not created");
    await db.transaction((tx) => ensureLead(tx, company.id, t));
    if (ip)
      await db
        .insert(companyAddresses)
        .values({ companyId: company.id, host: domain, ip, observedAt: t });
    await db.transaction((tx) => requestReevaluation(tx, company.id, t, { merge: true }));
    return company;
  }

  /** Bernard on Azure, Charley in a range the refresh drops, Howard in one it adds, Loman in one it moves, Wagner on an edge range it keeps and Willy with no address; all merged and checked for fits, Loman with a current fit. */
  async function world() {
    const [service] = await db
      .insert(services)
      .values({
        slug: "cloud",
        name: "Cloud",
        pitch: "We run your cloud.",
        priorityWeight: 1,
        active: true,
        activatedAt: ACTIVATED_AT,
        rules: [ON_CLOUD],
        llmThreshold: 25,
      })
      .returning({ id: services.id });
    if (!service) throw new Error("service not created");
    await refresh("aws", "101", BEFORE, t);
    await refresh("azure", "428", AZURE, t);
    const firms = {
      bernard: await hosted("bernard", "13.69.1.1"),
      charley: await hosted("charley", "3.200.1.1"),
      howard: await hosted("howard", "3.201.1.1"),
      loman: await hosted("loman", "3.120.1.1"),
      wagner: await hosted("wagner", "52.46.1.1"),
      willy: await hosted("willy", null),
    };
    await drainReevaluations(db, at(HOUR_MS));
    await db.update(leads).set({ fitsCheckedAt: t });
    await insertFit(db, {
      companyId: firms.loman.id,
      serviceId: service.id,
      createdAt: t,
      mergeSeq: 0,
    });
    return firms;
  }

  const marks = async () =>
    Object.fromEntries(
      (
        await db
          .select({
            domain: companies.domain,
            requested: reevaluations.requested,
            done: reevaluations.done,
            evidenceAt: reevaluations.evidenceAt,
            mergeAt: reevaluations.mergeAt,
            fitsAt: reevaluations.fitsAt,
          })
          .from(reevaluations)
          .innerJoin(companies, eq(companies.id, reevaluations.companyId))
      ).map(({ domain, ...mark }) => [domain, mark]),
    );

  const cloudRegions = async () =>
    (
      await db
        .select({ domain: companies.domain, region: sql<string>`${signals.value}->>'region'` })
        .from(signals)
        .innerJoin(companies, eq(companies.id, signals.companyId))
        .where(eq(signals.step, "cloud"))
        .orderBy(asc(companies.domain))
    ).map((r) => `${r.domain} ${r.region}`);

  test("a refresh that moves a prefix marks only the companies whose match changed, without evidence and with fits held", async () => {
    await world();
    const { logger, records } = captureLogs("info");

    await refresh("aws", "102", AFTER, at(DAY_MS), { now: at(DAY_MS), logger });

    const settled = { requested: 1, done: 1, evidenceAt: null, mergeAt: 1, fitsAt: 1 };
    const marked = { requested: 2, done: 1, evidenceAt: null, mergeAt: 2, fitsAt: 1 };
    expect(await marks()).toEqual({
      "bernard.example": settled,
      "charley.example": marked,
      "howard.example": marked,
      "loman.example": marked,
      "wagner.example": settled,
      "willy.example": settled,
    });
    const refreshed = records().filter((r) => r.msg === "cloud ranges refreshed");
    expect(refreshed).toEqual([expect.objectContaining({ provider: "aws", marked: 3 })]);
  });

  test("the same version marks no company", async () => {
    await world();

    await refresh("aws", "101", AFTER, at(DAY_MS));

    expect(Object.values(await marks()).map((m) => m.requested)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  test("after the pass their cloud_host region moved, no fit was queued, no fit has stale_at and fits_checked_at is unchanged", async () => {
    await world();
    expect(await cloudRegions()).toEqual([
      "bernard.example westeurope",
      "charley.example eu-west-2",
      "loman.example eu-central-1",
      "wagner.example GLOBAL",
    ]);

    await refresh("aws", "102", AFTER, at(DAY_MS));
    await drainReevaluations(db, at(DAY_MS + HOUR_MS));

    expect(await cloudRegions()).toEqual([
      "bernard.example westeurope",
      "howard.example us-east-1",
      "loman.example eu-west-1",
      "wagner.example GLOBAL",
    ]);
    expect(await sweepSettledFits(db, at(2 * DAY_MS))).toBe(0);
    expect(await db.select().from(jobs).where(eq(jobs.type, "qualify_fit"))).toEqual([]);
    expect((await db.select({ staleAt: fits.staleAt }).from(fits)).map((f) => f.staleAt)).toEqual([
      null,
    ]);
    const checked = await db.select({ at: leads.fitsCheckedAt }).from(leads);
    expect(checked.map((l) => l.at)).toEqual(Array(6).fill(t));
  });
});

describe("re-matching across providers and passes", () => {
  /** A company at `<name>.example` resolving to `ip`, with its cloud signals merged. */
  async function merged(name: string, ip: string) {
    const domain = `${name}.example`;
    const [company] = await db.insert(companies).values({ domain, name }).returning();
    if (!company) throw new Error("company not created");
    await db
      .insert(companyAddresses)
      .values({ companyId: company.id, host: domain, ip, observedAt: t });
    await db.transaction((tx) => requestReevaluation(tx, company.id, t, { merge: true }));
    await drainReevaluations(db, at(HOUR_MS));
    return company;
  }

  const cloudOf = async (companyId: string) =>
    (
      await db
        .select({ value: signals.value })
        .from(signals)
        .where(and(eq(signals.companyId, companyId), eq(signals.step, "cloud")))
    ).map((r) => r.value);

  const outstanding = async (companyId: string) => {
    const [mark] = await db
      .select({ requested: reevaluations.requested, done: reevaluations.done })
      .from(reevaluations)
      .where(eq(reevaluations.companyId, companyId));
    return (mark?.done ?? 0) < (mark?.requested ?? 0);
  };

  test("a stored signal whose area differs from its current match is marked and rewritten", async () => {
    await refresh(
      "aws",
      "101",
      [{ prefix: "3.120.0.0/16", region: "eu-central-1", service: "AMAZON" }],
      t,
    );
    const loman = await merged("loman", "3.120.1.1");
    await db
      .update(signals)
      .set({ value: sql`jsonb_set(${signals.value}, '{area}', '"other"')` })
      .where(and(eq(signals.companyId, loman.id), eq(signals.step, "cloud")));

    await refresh(
      "aws",
      "102",
      [{ prefix: "3.120.0.0/16", region: "eu-central-1", service: "AMAZON" }],
      at(DAY_MS),
    );
    expect(await outstanding(loman.id)).toBe(true);
    await drainReevaluations(db, at(DAY_MS + HOUR_MS));

    expect(await cloudOf(loman.id)).toEqual([
      { provider: "AWS", region: "eu-central-1", area: "EU", host: "loman.example" },
    ]);
  });

  test("an address moving between providers is marked by the refresh of either side", async () => {
    await refresh(
      "azure",
      "428",
      [{ prefix: "13.0.0.0/8", region: "westeurope", service: "AzureCloud" }],
      t,
    );
    await refresh("aws", "101", [], t);
    const loman = await merged("loman", "13.69.1.1");
    expect((await cloudOf(loman.id)).map((v) => (v as { provider: string }).provider)).toEqual([
      "Azure",
    ]);

    await refresh(
      "aws",
      "102",
      [{ prefix: "13.69.0.0/16", region: "us-east-1", service: "AMAZON" }],
      at(DAY_MS),
    );
    expect(await outstanding(loman.id)).toBe(true);
    await drainReevaluations(db, at(DAY_MS + HOUR_MS));
    expect(await cloudOf(loman.id)).toEqual([
      { provider: "AWS", region: "us-east-1", area: "US", host: "loman.example" },
    ]);

    await refresh("aws", "103", [], at(2 * DAY_MS));
    expect(await outstanding(loman.id)).toBe(true);
    await drainReevaluations(db, at(2 * DAY_MS + HOUR_MS));
    expect(await cloudOf(loman.id)).toEqual([
      { provider: "Azure", region: "westeurope", area: "EU", host: "loman.example" },
    ]);
  });

  test("a pass waits for a refresh holding the range state and merges its ranges", async () => {
    await refresh(
      "aws",
      "101",
      [{ prefix: "3.120.0.0/16", region: "eu-central-1", service: "AMAZON" }],
      t,
    );
    const loman = await merged("loman", "3.120.1.1");
    await db.transaction((tx) => requestReevaluation(tx, loman.id, at(DAY_MS), { merge: true }));
    const held = await heldTransaction(db, async (tx) => {
      await tx
        .select()
        .from(cloudRangeState)
        .where(eq(cloudRangeState.provider, "aws"))
        .for("update");
      await tx.delete(cloudRanges).where(eq(cloudRanges.provider, "aws"));
      await tx.insert(cloudRanges).values({
        provider: "aws",
        prefix: "3.120.0.0/16",
        region: "eu-west-2",
        area: "UK",
        service: "AMAZON",
      });
    });

    const passing = drainReevaluations(db, at(DAY_MS + HOUR_MS));
    await lockWaits(db, 1, passing);
    held.release();
    await held.done;
    await passing;

    expect(await cloudOf(loman.id)).toEqual([
      { provider: "AWS", region: "eu-west-2", area: "UK", host: "loman.example" },
    ]);
  });

  test("a pass merging on the old ranges while a refresh lands leaves no stale signal", async () => {
    const before: Range[] = [
      { prefix: "3.120.0.0/16", region: "eu-central-1", service: "AMAZON" },
      { prefix: "3.200.0.0/16", region: "eu-west-2", service: "AMAZON" },
    ];
    const after: Range[] = [{ prefix: "3.200.0.0/16", region: "eu-central-1", service: "AMAZON" }];
    await refresh("aws", "101", before, t);
    const loman = await merged("loman", "3.120.1.1");
    await db
      .update(companyAddresses)
      .set({ ip: "3.200.1.1" })
      .where(eq(companyAddresses.companyId, loman.id));
    await db.transaction((tx) => requestReevaluation(tx, loman.id, at(DAY_MS), { merge: true }));
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let mergedOld = () => {};
    const merging = new Promise<void>((resolve) => {
      mergedOld = resolve;
    });
    const steps = {
      ...PASS_STEPS,
      cloud: async (...args: Parameters<typeof mergeCloud>) => {
        const changed = await mergeCloud(...args);
        mergedOld();
        await gate;
        return changed;
      },
    };
    const ctx = { logger: silentLogger, issues: { record: async () => {} }, afterCommit: () => {} };
    const pass = db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      await reevaluateCompany(tx, loman.id, at(DAY_MS), ctx, steps);
    });
    await merging;

    const refreshing = refresh("aws", "102", after, at(DAY_MS));
    await lockWaits(db, 1, refreshing);
    release();
    await Promise.all([pass, refreshing]);
    await drainReevaluations(db, at(DAY_MS + HOUR_MS));

    expect(await cloudOf(loman.id)).toEqual([
      { provider: "AWS", region: "eu-central-1", area: "EU", host: "loman.example" },
    ]);
  });
});

describe("queueCloudRefreshes", () => {
  test("the scheduler queues each provider once and not again within 7 days", async () => {
    await tick(db, t);
    expect(await queuedProviders()).toEqual(["aws", "azure", "gcp"]);

    await tick(db, at(60_000));
    expect(await queuedProviders()).toEqual(["aws", "azure", "gcp"]);
    expect(await db.select().from(jobs)).toHaveLength(3);

    const claimed = await claimFor(db, workerId, ["net", "job:cloud_ranges"], 3, 60, {
      now: at(2 * 60_000),
    });
    for (const job of claimed) {
      const { provider } = job.payload as { provider: CloudProvider };
      const now = at(2 * 60_000);
      await completeJob(db, job, { provider, version: "101", ranges: [] }, { now });
    }

    await tick(db, at(2 * DAY_MS));
    await tick(db, at(7 * DAY_MS));
    expect(await queuedProviders()).toEqual([]);

    await tick(db, at(7 * DAY_MS + 3 * 60_000));
    expect(await queuedProviders()).toEqual(["aws", "azure", "gcp"]);
  });

  test("after a failed refresh the scheduler waits a day before queueing again", async () => {
    await refresh("azure", "428", AZURE, t);
    await refresh("gcp", "1", [], t);
    await tick(db, at(8 * DAY_MS));
    expect(await queuedProviders()).toEqual(["aws", "azure", "gcp"]);
    await db
      .update(jobs)
      .set({ status: "failed", lastError: "no Azure service tags file" })
      .where(and(eq(jobs.type, "cloud_ranges"), eq(jobs.status, "queued")));

    await tick(db, at(8 * DAY_MS + 23 * HOUR_MS));
    expect(await queuedProviders()).toEqual([]);

    await tick(db, at(9 * DAY_MS + 60_000));
    expect(await queuedProviders()).toEqual(["aws", "azure", "gcp"]);
  });
});
