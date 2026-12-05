import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS } from "@willy/shared";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, companyResearch, fits, flowRuns, jobs, services } from "../src/db/schema";
import { fail } from "../src/jobs/queue";
import { ensureLead } from "../src/leads/lifecycle";
import { queueResearch } from "../src/research/queue";
import { pruneResearch, recordResearchFailures } from "../src/research/store";
import { putLlmSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  insertFit,
  resetDb,
  testDb,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-04T10:00:00Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const at = (offsetMs: number) => new Date(t.getTime() + offsetMs);

const MODEL = { provider: "deepseek", model: "deepseek-flash" } as const;
const CAPABILITIES = ["llm:deepseek:deepseek-flash:search", "job:research"];

const RESULT = {
  text: "## Company\nLoman sells on the road [w1]. It ships from Brooklyn [w2].",
  sources: [
    { n: 1, url: "https://loman.example/about", title: "About", citedText: "Loman sells [w1]." },
    { n: 2, url: "https://news.example/loman", title: "News", citedText: "It ships [w2]." },
  ],
  usage: { promptTokens: 1200, completionTokens: 300, serverToolUse: { web_search: 2 } },
  seconds: 40,
};

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
  await putLlmSettings(db, { research: MODEL }, t);
});

/** Loman, a prospect, with an active cloud service and an inactive llm-ops one. */
async function world() {
  const [company] = await db
    .insert(companies)
    .values({ domain: "loman.example", name: "Loman Brothers" })
    .returning();
  if (!company) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, company.id, t));
  const [cloud] = await db
    .insert(services)
    .values([
      {
        slug: "cloud",
        name: "Cloud",
        pitch: "We run your cloud.",
        targetSignals: ["Runs on AWS"],
        active: true,
        activatedAt: ACTIVATED_AT,
      },
      { slug: "llm-ops", name: "LLM ops", pitch: "We cut your model bill.", active: false },
    ])
    .returning();
  if (!cloud) throw new Error("service not created");
  return { company, service: cloud };
}

const queue = (company: { id: string; domain: string; name: string }, now = t) =>
  db.transaction((tx) => queueResearch(tx, company, MODEL, now, 10));

async function claim(now: Date) {
  const [job] = await claimFor(db, workerId, CAPABILITIES, 1, 60, { now });
  if (!job) throw new Error("no research job claimed");
  return job;
}

async function land(company: { id: string; domain: string; name: string }, now: Date) {
  await queue(company, now);
  const job = await claim(now);
  expect(await completeJob(db, job, RESULT, { now })).toBe("ok");
  return job;
}

/** A research attempt row of the company that finished `hours` after `t`. */
const attempt = (companyId: string, status: "done" | "failed", hours: number) => ({
  companyId,
  status,
  reason: status === "failed" ? "deepseek research timed out" : null,
  provider: "deepseek",
  model: "deepseek-flash",
  brief: status === "done" ? "## Company\nLoman." : null,
  createdAt: at(hours * HOUR_MS),
  finishedAt: at(hours * HOUR_MS),
});

/** Inserts done(1), failed(2), failed(3), done(4) and failed(5..8) for the company; returns their ids in that order. */
async function history(companyId: string) {
  const rows = await db
    .insert(companyResearch)
    .values([
      attempt(companyId, "done", 1),
      attempt(companyId, "failed", 2),
      attempt(companyId, "failed", 3),
      attempt(companyId, "done", 4),
      ...[5, 6, 7, 8].map((h) => attempt(companyId, "failed", h)),
    ])
    .returning({ id: companyResearch.id });
  return rows.map((r) => r.id);
}

const researchRows = () =>
  db.select().from(companyResearch).orderBy(asc(companyResearch.finishedAt));

describe("queueResearch", () => {
  test("queueResearch queues one research step that needs the search capability", async () => {
    const { company } = await world();

    expect(await queue(company)).toBe(true);
    expect(await queue(company)).toBe(false);

    const rows = await db.select().from(jobs);
    expect(rows).toHaveLength(1);
    const [job] = rows;
    expect(job?.type).toBe("research");
    expect(job?.flowNode).toBe("research");
    expect(job?.companyId).toBe(company.id);
    expect(job?.requires).toContain("llm:deepseek:deepseek-flash:search");
    const payload = JOBS.research.payload.parse(job?.payload);
    expect(payload.serviceSlugs).toEqual(["cloud"]);
    expect(payload.model).toEqual(MODEL);
    expect(payload.prompt.version).toBe("research-v1");
  });
});

describe("applyResearch", () => {
  test("a completed research job stores a done row that expires in 30 days", async () => {
    const { company } = await world();

    const job = await land(company, t);

    const [row] = await researchRows();
    expect(row?.status).toBe("done");
    expect(row?.brief).toBe(RESULT.text);
    expect(row?.sources).toHaveLength(2);
    expect(row?.promptVersion).toBe("research-v1");
    expect(row?.jobId).toBe(job.id);
    expect(row?.companyId).toBe(company.id);
    expect(row?.finishedAt).toEqual(t);
    expect(row?.startedAt).toEqual(at(-40_000));
    expect((row?.expiresAt?.getTime() ?? 0) - (row?.finishedAt.getTime() ?? 0)).toBe(30 * DAY_MS);
  });

  test("the first brief stales the company's fits; a later one does not", async () => {
    const { company, service } = await world();
    await drainReevaluations(db, t);
    const mergeSeq = async () =>
      (await db.select().from(companies).where(eq(companies.id, company.id)))[0]?.mergeSeq ?? 0;
    const fit = await insertFit(db, {
      companyId: company.id,
      serviceId: service.id,
      createdAt: t,
      mergeSeq: await mergeSeq(),
    });
    const staleAt = async () =>
      (await db.select().from(fits).where(eq(fits.id, fit.id)))[0]?.staleAt ?? null;

    await land(company, at(HOUR_MS));
    await drainReevaluations(db, at(HOUR_MS));
    expect(await staleAt()).toEqual(at(HOUR_MS));

    await db
      .update(fits)
      .set({ staleAt: null, mergeSeq: await mergeSeq() })
      .where(eq(fits.id, fit.id));
    await land(company, at(2 * HOUR_MS));
    await drainReevaluations(db, at(2 * HOUR_MS));
    expect(await staleAt()).toBeNull();
  });
});

describe("recordResearchFailures", () => {
  test("a research job that fails for good gets a failed row with its error", async () => {
    const { company } = await world();
    await queue(company);
    const first = await claim(t);
    expect(
      await fail(db, first.id, first.leaseToken, "deepseek research timed out", { now: t }),
    ).not.toBe("lost");
    const second = await claim(at(HOUR_MS));
    await fail(db, second.id, second.leaseToken, "deepseek research answered 503", {
      now: at(HOUR_MS),
    });

    expect(await recordResearchFailures(db, at(2 * HOUR_MS))).toBe(1);
    expect(await recordResearchFailures(db, at(3 * HOUR_MS))).toBe(0);

    const rows = await researchRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: company.id,
      jobId: first.id,
      status: "failed",
      reason: "deepseek research answered 503",
      provider: "deepseek",
      model: "deepseek-flash",
      promptVersion: "research-v1",
      serviceSlugs: ["cloud"],
    });
  });
});

describe("recordResearchFailures after pruning", () => {
  test("a pruned failure is not recorded again", async () => {
    const { company } = await world();
    await queue(company);
    const first = await claim(t);
    await fail(db, first.id, first.leaseToken, "deepseek research timed out", { now: t });
    const second = await claim(at(HOUR_MS));
    await fail(db, second.id, second.leaseToken, "deepseek research timed out", {
      now: at(HOUR_MS),
    });
    expect(await recordResearchFailures(db, at(2 * HOUR_MS))).toBe(1);
    await db
      .insert(companyResearch)
      .values([
        attempt(company.id, "done", 3),
        ...[4, 5, 6].map((h) => attempt(company.id, "failed", h)),
      ]);
    await pruneResearch(db, [company.id]);
    expect((await researchRows()).some((r) => r.jobId === first.id)).toBe(false);

    expect(await recordResearchFailures(db, at(7 * HOUR_MS))).toBe(0);
    expect((await researchRows()).some((r) => r.jobId === first.id)).toBe(false);
  });
});

describe("pruneResearch", () => {
  test("pruning keeps the latest done row, the attempts the retry count reads and the last three", async () => {
    const { company } = await world();
    const ids = await history(company.id);

    expect(await pruneResearch(db, [company.id])).toBe(3);

    const kept = (await researchRows()).map((r) => r.id);
    expect(kept).toEqual(ids.slice(3));
  });

  test("a run started after older failures lets them go and keeps the attempts after it", async () => {
    const { company } = await world();
    const inserted = await db
      .insert(companyResearch)
      .values([1, 2, 4, 5, 6, 7].map((h) => attempt(company.id, "failed", h)))
      .returning({ id: companyResearch.id });
    await db.insert(flowRuns).values({ companyId: company.id, startedAt: at(3 * HOUR_MS) });

    expect(await pruneResearch(db, [company.id])).toBe(2);

    const kept = (await researchRows()).map((r) => r.id);
    expect(kept).toEqual(inserted.slice(2).map((r) => r.id));
  });

  test("a landed brief prunes its own company's attempts only", async () => {
    const { company } = await world();
    const [other] = await db
      .insert(companies)
      .values({ domain: "wagner.example", name: "Wagner" })
      .returning();
    if (!other) throw new Error("company not created");
    await history(company.id);
    const theirs = await history(other.id);

    const job = await land(company, at(10 * HOUR_MS));

    const rows = await researchRows();
    expect(
      rows
        .filter((r) => r.companyId === other.id)
        .map((r) => r.id)
        .sort(),
    ).toEqual([...theirs].sort());
    expect(rows.filter((r) => r.companyId === company.id).map((r) => r.jobId ?? r.status)).toEqual([
      "failed",
      "failed",
      job.id,
    ]);
  });
});
