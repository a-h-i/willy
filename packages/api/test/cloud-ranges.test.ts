import { beforeEach, describe, expect, test } from "bun:test";
import type { CloudProvider } from "@willy/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { cloudRangeState, cloudRanges, jobs } from "../src/db/schema";
import { enqueueOnce } from "../src/jobs/queue";
import { tick } from "../src/scheduler";
import { createWorkerToken } from "../src/workers/tokens";
import { captureLogs, claimFor, completeJob, resetDb, testDb } from "./helpers";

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
