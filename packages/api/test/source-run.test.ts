import { beforeEach, describe, expect, test } from "bun:test";
import type { Candidate, CandidateFacts, Rule } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companyKeywords,
  companySources,
  droppedCandidates,
  jobs,
  leads,
  reevaluations,
  ruleResults,
  services,
  settings,
  sourceRuns,
  sources,
} from "../src/db/schema";
import { complete, enqueue } from "../src/jobs/queue";
import { sweepSettledFits } from "../src/qualify/sweep";
import { evaluateCompany } from "../src/rules/evaluate";
import { seedSources } from "../src/sources/seed";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import { ACTIVATED, applierOf, claimFor, drainReevaluations, resetDb, testDb } from "./helpers";

let db: Db;
let workerId: string;
let t: Date;

const DAY_MS = 86_400_000;

function cand(name: string, domain: string | null, facts: CandidateFacts = {}): Candidate {
  return { name, url: null, domain, sourceUrl: `https://list.example/${name}`, facts, tenders: [] };
}

async function createSource(name: string, overrides: Partial<typeof sources.$inferInsert> = {}) {
  const [row] = await db
    .insert(sources)
    .values({
      kind: "yc",
      name,
      config: {},
      filters: {
        maxTeamSize: 50,
        regionsInclude: [],
        regionsExclude: [],
        maxAgeDays: null,
        excludeStatuses: ["inactive", "acquired"],
      },
      ...overrides,
    })
    .returning({ id: sources.id });
  if (!row) throw new Error("source not created");
  return row.id;
}

async function startRuns(sourceIds: string[]) {
  for (const sourceId of sourceIds) {
    await enqueue(db, "source_run", { sourceId, kind: "yc", config: {} }, { now: t });
  }
  const claimed = await claimFor(db, workerId, ["net", "job:source_run"], sourceIds.length, 60, {
    now: t,
  });
  if (claimed.length !== sourceIds.length) throw new Error("expected every run to be claimed");
  return sourceIds.map((sourceId) => {
    const job = claimed.find((j) => (j.payload as { sourceId: string }).sourceId === sourceId);
    if (!job) throw new Error(`no claimed run for ${sourceId}`);
    return job;
  });
}

function finish(job: { id: string; leaseToken: string }, candidates: Candidate[]) {
  return complete(db, job.id, job.leaseToken, { candidates }, applierOf("source_run"), { now: t });
}

async function runSource(sourceId: string, candidates: Candidate[]) {
  const [job] = await startRuns([sourceId]);
  if (!job) throw new Error("no run started");
  expect(await finish(job, candidates)).toBe("ok");
  const [run] = await db.select().from(sourceRuns).where(eq(sourceRuns.jobId, job.id));
  return run;
}

async function company(domain: string) {
  const [row] = await db.select().from(companies).where(eq(companies.domain, domain));
  return row;
}

async function enrichKeys() {
  const rows = await db
    .select({ key: jobs.idempotencyKey })
    .from(jobs)
    .where(eq(jobs.status, "queued"));
  return rows
    .map((r) => r.key)
    .filter((key) => key?.startsWith("flow:enrich_"))
    .sort();
}

const GROWN: Rule = {
  id: "grown",
  label: "More than 20 people",
  kind: "fact",
  expr: "company.teamSize > 20",
  effect: { points: 10 },
};

async function serviceId(slug: string) {
  const [row] = await db.select({ id: services.id }).from(services).where(eq(services.slug, slug));
  return row?.id;
}

async function scoresOf(companyId: string) {
  const rows = await db
    .select({ score: ruleResults.score })
    .from(ruleResults)
    .where(eq(ruleResults.companyId, companyId));
  return rows.map((r) => r.score);
}

async function evaluatedAt(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  return row?.rulesEvaluatedAt;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  t = new Date("2026-12-01T10:00:00Z");
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("source run applier", () => {
  test("passing candidates create companies and start enrichment", async () => {
    const src = await createSource("yc");
    const run = await runSource(src, [
      cand("Acme", "https://www.Acme.com/about", { teamSize: 10 }),
      cand("Beta", "beta.io"),
    ]);

    expect(run).toEqual(
      expect.objectContaining({
        sourceId: src,
        found: 2,
        dropped: 0,
        created: 2,
        merged: 0,
        dropReasons: {},
        finishedAt: t,
      }),
    );
    expect(await company("acme.com")).toEqual(
      expect.objectContaining({
        name: "Acme",
        firstSeenAt: t,
        lastSeenAt: t,
        enrichRequestedAt: t,
        lastEnrichedAt: null,
      }),
    );
    expect(await enrichKeys()).toEqual([
      "flow:enrich_dns:acme.com",
      "flow:enrich_dns:beta.io",
      "flow:enrich_http:acme.com",
      "flow:enrich_http:beta.io",
    ]);
    const [dns] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.idempotencyKey, "flow:enrich_dns:acme.com"));
    expect(dns).toMatchObject({
      type: "enrich_dns",
      flowNode: "enrich_dns",
      companyId: (await company("acme.com"))?.id,
      payload: { domain: "acme.com" },
    });
    const links = await db.select().from(companySources).where(eq(companySources.sourceId, src));
    expect(links).toHaveLength(2);
    const [source] = await db.select().from(sources).where(eq(sources.id, src));
    expect(source?.lastRunAt).toEqual(t);
  });

  test("a source run stamps the companies it creates, not the ones it only merges", async () => {
    const src = await createSource("yc");
    const first = await runSource(src, [cand("Acme", "acme.com")]);
    t = new Date(t.getTime() + DAY_MS + 123);
    const second = await runSource(src, [cand("Acme", "acme.com"), cand("Beta", "beta.io")]);

    expect(second?.startedAt).toEqual(t);
    expect((await company("acme.com"))?.sourceRunId).toBe(first?.id ?? "");
    expect((await company("beta.io"))?.sourceRunId).toBe(second?.id ?? "");
  });

  test("a re-applied run keeps its run row and stamps what it creates with it", async () => {
    const src = await createSource("yc");
    const run = await runSource(src, [cand("Acme", "acme.com")]);
    if (!run?.jobId) throw new Error("run has no job");
    const started = t;
    t = new Date(t.getTime() + 60_000);
    const job = {
      id: run.jobId,
      type: "source_run",
      payload: { sourceId: src, kind: "yc", config: {} },
      result: { candidates: [cand("Acme", "acme.com"), cand("Beta", "beta.io")] },
      flowNode: null,
      priority: 0,
      companyId: null,
      sessionId: null,
    };

    await db.transaction((tx) => applierOf("source_run")(tx, job, t));

    const runs = await db.select().from(sourceRuns);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(
      expect.objectContaining({ id: run.id, startedAt: started, finishedAt: t, created: 1 }),
    );
    expect((await company("beta.io"))?.sourceRunId).toBe(run.id);
  });

  test("failing candidates are recorded with reason and counted", async () => {
    await db.insert(settings).values({ key: "domainBlocklist", value: ["spam.com"] });
    const src = await createSource("yc");
    const run = await runSource(src, [
      cand("Big", "big.com", { teamSize: 500 }),
      cand("Spam", "spam.com"),
      cand("Gone", "gone.com", { status: "Inactive" }),
    ]);

    expect(run).toMatchObject({
      found: 3,
      dropped: 3,
      created: 0,
      merged: 0,
      dropReasons: { team_too_large: 1, blocklisted: 1, status_excluded: 1 },
    });
    const [big] = await db
      .select()
      .from(droppedCandidates)
      .where(eq(droppedCandidates.domain, "big.com"));
    expect(big).toEqual(
      expect.objectContaining({
        sourceId: src,
        reason: "team_too_large",
        facts: { teamSize: 500 },
        filterVersion: 1,
        droppedAt: t,
      }),
    );
    expect(await db.select().from(companies)).toHaveLength(0);
    expect(await enrichKeys()).toEqual([]);
  });

  test("unchanged dropped candidate is not re-evaluated", async () => {
    const src = await createSource("yc");
    const big = cand("Big", "big.com", { teamSize: 100, tags: ["b2b"] });
    await runSource(src, [big]);
    await db
      .update(sources)
      .set({
        filters: {
          maxTeamSize: 500,
          regionsInclude: [],
          regionsExclude: [],
          maxAgeDays: null,
          excludeStatuses: [],
        },
      })
      .where(eq(sources.id, src));

    const reordered = cand("Big", "big.com", { tags: ["b2b"], teamSize: 100 });
    const skipped = await runSource(src, [reordered]);
    expect(skipped).toMatchObject({ dropped: 1, created: 0, dropReasons: { team_too_large: 1 } });
    expect(await company("big.com")).toBeUndefined();

    await db.update(sources).set({ filterVersion: 2 }).where(eq(sources.id, src));
    const reevaluated = await runSource(src, [big]);
    expect(reevaluated).toMatchObject({ dropped: 0, created: 1, dropReasons: {} });
    expect(await company("big.com")).toBeDefined();
    expect(await db.select().from(droppedCandidates)).toHaveLength(0);
  });

  test("a dropped candidate whose facts changed is re-evaluated", async () => {
    const src = await createSource("yc");
    await runSource(src, [cand("Big", "big.com", { teamSize: 100 })]);
    const run = await runSource(src, [cand("Big", "big.com", { teamSize: 20 })]);
    expect(run).toMatchObject({ dropped: 0, created: 1 });
    expect(await db.select().from(droppedCandidates)).toHaveLength(0);
  });

  test("same domain from a second source attaches the source without new enrichment when fresh", async () => {
    const yc = await createSource("yc");
    const hn = await createSource("hn", { kind: "hn", config: { mode: "show_hn" } });
    await runSource(yc, [cand("Acme", "acme.com", { batch: "W26" })]);
    await db.update(jobs).set({ status: "done" });
    await db
      .update(companies)
      .set({ lastEnrichedAt: new Date(t.getTime() - DAY_MS) })
      .where(eq(companies.domain, "acme.com"));

    t = new Date(t.getTime() + DAY_MS);
    const run = await runSource(hn, [cand("ACME Inc", "acme.com", { teamSize: 4 })]);

    expect(run).toMatchObject({ found: 1, created: 0, merged: 1 });
    const acme = await company("acme.com");
    expect(acme).toEqual(expect.objectContaining({ name: "Acme", lastSeenAt: t }));
    expect(acme?.enrichRequestedAt).not.toEqual(t);
    expect(await enrichKeys()).toEqual([]);
    const links = await db.select().from(companySources);
    expect(links).toHaveLength(2);
    expect(links.find((l) => l.sourceId === hn)).toMatchObject({ facts: { teamSize: 4 } });
  });

  test("a source sighting records when the source first saw the company and keeps it on later sightings", async () => {
    const yc = await createSource("yc");
    const first = t;
    await runSource(yc, [cand("Acme", "acme.com")]);
    t = new Date(t.getTime() + DAY_MS);
    await runSource(yc, [cand("Acme", "acme.com")]);
    const [link] = await db.select().from(companySources);
    expect(link?.firstSeenAt).toEqual(first);
    expect(link?.seenAt).toEqual(t);
  });

  test("a source re-run that changes team size re-evaluates the company", async () => {
    const yc = await createSource("yc");
    await db
      .insert(services)
      .values({ slug: "scale", name: "Scale", pitch: "", ...ACTIVATED, rules: [GROWN] });
    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 10 })]);
    const loman = await company("loman.example");
    if (!loman) throw new Error("company not merged");
    await db.transaction((tx) => evaluateCompany(tx, loman.id, t));
    expect(await scoresOf(loman.id)).toEqual([0]);

    t = new Date(t.getTime() + DAY_MS);
    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 30 })]);
    await drainReevaluations(db, t);

    expect(await scoresOf(loman.id)).toEqual([10]);
    expect(await evaluatedAt(loman.id)).toEqual(t);
  });

  test("a source re-run that makes a service pass queues its fit on the next sweep", async () => {
    const yc = await createSource("yc");
    await db.insert(services).values({
      slug: "scale",
      name: "Scale",
      pitch: "",
      ...ACTIVATED,
      rules: [GROWN],
      llmThreshold: 10,
    });
    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 10 })]);
    const loman = await company("loman.example");
    if (!loman) throw new Error("company not merged");
    await factsDone(db, loman.id, t);
    await db.transaction((tx) => evaluateCompany(tx, loman.id, t));
    t = new Date(t.getTime() + DAY_MS);
    expect(await sweepSettledFits(db, t)).toBe(0);

    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 30 })]);
    await drainReevaluations(db, t);

    expect(await sweepSettledFits(db, t)).toBe(1);
    const fitKeys = (await db.select().from(jobs).where(eq(jobs.type, "qualify_fit"))).map(
      (j) => j.idempotencyKey,
    );
    expect(fitKeys).toEqual([`fit:${loman.id}:${(await serviceId("scale")) ?? ""}`]);
  });

  test("a source run that changes a company's facts marks it, one that adds a link marks it, and one that only sees it again does not", async () => {
    const yc = await createSource("yc");
    const hn = await createSource("hn", { kind: "hn", config: { mode: "show_hn" } });
    const requested = async () => {
      const [row] = await db
        .select({ requested: reevaluations.requested })
        .from(reevaluations)
        .innerJoin(companies, eq(companies.id, reevaluations.companyId))
        .where(eq(companies.domain, "loman.example"));
      return row?.requested ?? 0;
    };
    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 10 })]);
    expect(await requested()).toBe(0);

    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 10 })]);
    expect(await requested()).toBe(0);

    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 30 })]);
    expect(await requested()).toBe(1);

    await runSource(hn, [cand("Loman", "loman.example")]);
    expect(await requested()).toBe(2);
  });

  test("a new source link's tags become source_tag keywords after the pass", async () => {
    const yc = await createSource("yc");
    const hn = await createSource("hn", { kind: "hn", config: { mode: "show_hn" } });
    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 10 })]);
    await drainReevaluations(db, t);

    await runSource(hn, [cand("Loman", "loman.example", { tags: ["Logistics", "B2B"] })]);
    await drainReevaluations(db, t);

    const rows = await db
      .select({ text: companyKeywords.text, origin: companyKeywords.origin })
      .from(companyKeywords)
      .orderBy(companyKeywords.text);
    expect(rows).toEqual([
      { text: "B2B", origin: "source_tag" },
      { text: "Logistics", origin: "source_tag" },
    ]);
  });

  test("a source re-run with the same facts leaves the evaluation alone", async () => {
    const yc = await createSource("yc");
    await db
      .insert(services)
      .values({ slug: "scale", name: "Scale", pitch: "", ...ACTIVATED, rules: [GROWN] });
    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 30 })]);
    const loman = await company("loman.example");
    if (!loman) throw new Error("company not merged");
    const evaluated = t;
    await db.transaction((tx) => evaluateCompany(tx, loman.id, evaluated));

    t = new Date(t.getTime() + DAY_MS);
    await runSource(yc, [cand("Loman", "loman.example", { teamSize: 30 })]);

    expect(await evaluatedAt(loman.id)).toEqual(evaluated);
  });

  test("a stale company seen again is not re-enriched", async () => {
    const yc = await createSource("yc");
    const firstSeen = t;
    await runSource(yc, [cand("Acme", "acme.com")]);
    await db.update(jobs).set({ status: "done" });
    await db
      .update(companies)
      .set({ lastEnrichedAt: new Date(t.getTime() - 31 * DAY_MS) })
      .where(eq(companies.domain, "acme.com"));

    t = new Date(t.getTime() + DAY_MS);
    const run = await runSource(yc, [cand("Acme", "acme.com")]);

    expect(run).toMatchObject({ created: 0, merged: 1 });
    expect(await enrichKeys()).toEqual([]);
    expect((await company("acme.com"))?.enrichRequestedAt).toEqual(firstSeen);
  });

  test("two candidates with the same domain in one run", async () => {
    const src = await createSource("yc");
    const run = await runSource(src, [
      cand("Big", "big.com", { teamSize: 500 }),
      cand("Big again", "https://www.big.com", { teamSize: 5 }),
    ]);

    expect(run).toMatchObject({
      found: 2,
      dropped: 2,
      created: 0,
      dropReasons: { team_too_large: 1, duplicate: 1 },
    });
    expect(await company("big.com")).toBeUndefined();
    expect(await db.select().from(droppedCandidates)).toMatchObject([
      { domain: "big.com", reason: "team_too_large" },
    ]);
  });

  test("a domain removed from the blocklist is admitted on the next run", async () => {
    await db.insert(settings).values({ key: "domainBlocklist", value: ["acme.com"] });
    const src = await createSource("yc");
    const blocked = await runSource(src, [cand("Acme", "acme.com")]);
    expect(blocked).toMatchObject({ dropped: 1, dropReasons: { blocklisted: 1 } });

    await db.update(settings).set({ value: [] }).where(eq(settings.key, "domainBlocklist"));
    const run = await runSource(src, [cand("Acme", "acme.com")]);
    expect(run).toMatchObject({ dropped: 0, created: 1 });
    expect(await company("acme.com")).toBeDefined();
  });

  test("the seeded YC source drops batches older than two years", async () => {
    await seedSources(db);
    const [yc] = await db.select().from(sources).where(eq(sources.kind, "yc"));
    if (!yc) throw new Error("yc not seeded");
    const run = await runSource(yc.id, [
      cand("Old", "old.com", { batch: "Winter 2022", postedAt: "2022-01-01T00:00:00.000Z" }),
      cand("New", "new.com", { batch: "Summer 2026", postedAt: "2026-06-01T00:00:00.000Z" }),
    ]);
    expect(run).toMatchObject({ created: 1, dropped: 1, dropReasons: { too_old: 1 } });
    expect(await company("new.com")).toBeDefined();
  });

  test("a malformed blocklist setting is treated as empty", async () => {
    await db.insert(settings).values({ key: "domainBlocklist", value: { not: "a list" } });
    const src = await createSource("yc");
    const run = await runSource(src, [cand("Acme", "acme.com")]);
    expect(run).toMatchObject({ created: 1, dropped: 0 });
  });

  test("concurrent source results merge into one company", async () => {
    const yc = await createSource("yc");
    const hn = await createSource("hn", { kind: "hn", config: { mode: "show_hn" } });
    const [a, b] = await startRuns([yc, hn]);
    if (!a || !b) throw new Error("runs not started");

    const outcomes = await Promise.all([
      finish(a, [cand("Acme", "acme.com"), cand("Zeta", "zeta.com")]),
      finish(b, [cand("Zeta", "zeta.com"), cand("Acme", "acme.com")]),
    ]);

    expect(outcomes).toEqual(["ok", "ok"]);
    expect(await db.select().from(companies)).toHaveLength(2);
    const acme = await company("acme.com");
    if (!acme) throw new Error("acme missing");
    expect(
      await db.select().from(companySources).where(eq(companySources.companyId, acme.id)),
    ).toHaveLength(2);
    const dns = await db
      .select()
      .from(jobs)
      .where(eq(jobs.idempotencyKey, "flow:enrich_dns:acme.com"));
    expect(dns).toHaveLength(1);
    const runs = await db.select().from(sourceRuns);
    expect(runs.reduce((n, r) => n + r.created, 0)).toBe(2);
    expect(runs.reduce((n, r) => n + r.merged, 0)).toBe(2);
  });

  test("cap_reached counts extra new companies", async () => {
    const src = await createSource("yc", { maxNewPerRun: 2 });
    await runSource(src, [cand("Old", "old.com")]);

    const run = await runSource(src, [
      cand("A", "a.com"),
      cand("B", "b.com"),
      cand("Old", "old.com"),
      cand("C", "c.com"),
    ]);

    expect(run).toMatchObject({
      found: 4,
      created: 2,
      merged: 1,
      dropped: 1,
      dropReasons: { cap_reached: 1 },
    });
    expect(await company("c.com")).toBeUndefined();
    expect(await db.select().from(droppedCandidates)).toHaveLength(0);
  });

  test("no_company_domain is dropped", async () => {
    const src = await createSource("hn", { kind: "hn", config: { mode: "show_hn" } });
    const run = await runSource(src, [
      { ...cand("Tool", null), url: "https://github.com/someone/tool" },
      { ...cand("App", null), url: "https://app.vercel.app" },
      cand("Nameless", null),
    ]);

    expect(run).toMatchObject({
      found: 3,
      dropped: 3,
      dropReasons: { no_company_domain: 2, no_domain: 1 },
    });
    expect(await db.select().from(companies)).toHaveLength(0);
    expect(await db.select().from(droppedCandidates)).toHaveLength(0);
  });

  test("a run for a deleted source records nothing", async () => {
    const src = await createSource("yc");
    const [job] = await startRuns([src]);
    if (!job) throw new Error("no run started");
    await db.delete(sources).where(eq(sources.id, src));

    expect(await finish(job, [cand("Acme", "acme.com")])).toBe("ok");
    expect(await db.select().from(companies)).toHaveLength(0);
    expect(await db.select().from(sourceRuns)).toHaveLength(0);
  });
});
