import { beforeEach, describe, expect, test } from "bun:test";
import type { JobStatus, QueueStages, Verdict } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, jobs, leads, reevaluations, sources } from "../src/db/schema";
import { queueStages } from "../src/pipelines/queue";
import { requestReevaluation } from "../src/reevaluation/mark";
import { resetDb, testApp, testDb } from "./helpers";

let db: Db;
const now = new Date("2026-12-01T12:00:00.000Z");
const MIN_MS = 60_000;
const ago = (ms: number) => new Date(now.getTime() - ms);

let seq = 0;
async function job(
  type: string,
  payload: object,
  status: JobStatus = "queued",
  at: { createdAt?: Date; runAfter?: Date; flowNode?: string } = {},
) {
  const createdAt = at.createdAt ?? ago(MIN_MS);
  await db.insert(jobs).values({
    type,
    payload,
    status,
    flowNode: at.flowNode ?? null,
    maxAttempts: 3,
    idempotencyKey: `k${seq++}`,
    createdAt,
    runAfter: at.runAfter ?? createdAt,
  });
}

async function source(name: string) {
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
        excludeStatuses: [],
      },
    })
    .returning({ id: sources.id });
  if (!row) throw new Error("source not created");
  return row.id;
}

const fitPayload = (serviceId: string, name: string) => ({
  companyId: crypto.randomUUID(),
  serviceId,
  service: { name, pitch: "p", targetSignals: [], disqualifiers: [] },
  dossier: {},
});

async function lead(domain: string, status: "new" | "ready", statusReason: Verdict | null = null) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: domain, firstSeenAt: ago(MIN_MS) })
    .returning({ id: companies.id });
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, status, statusReason, statusAt: ago(MIN_MS) });
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("queueStages", () => {
  test("an empty queue has no groups and no oldest job", async () => {
    const q = await queueStages(db);
    for (const stage of [q.stages.ingest, q.stages.enrich, q.stages.fit]) {
      expect(stage).toEqual({ waiting: 0, running: 0, oldestWaitingSince: null, groups: [] });
    }
    expect(q.ready).toBe(0);
  });

  test("ingest groups source runs by source name with waiting and running counts", async () => {
    const yc = await source("YC directory");
    const hn = await source("Show HN");
    await job("source_run", { sourceId: yc });
    await job("source_run", { sourceId: yc });
    await job("source_run", { sourceId: yc }, "leased");
    await job("source_run", { sourceId: hn });
    await job("source_run", { sourceId: hn }, "done");

    const { ingest } = (await queueStages(db)).stages;
    expect(ingest.waiting).toBe(3);
    expect(ingest.running).toBe(1);
    expect(ingest.groups.map(({ label, waiting, running }) => [label, waiting, running])).toEqual([
      ["YC directory", 2, 1],
      ["Show HN", 1, 0],
    ]);
  });

  test("enrich groups by job type with a human label and falls back to the type name", async () => {
    await job("enrich_dns", { domain: "a.example" });
    await job("enrich_dns", { domain: "b.example" });
    await job("enrich_jobs", { domain: "a.example" });
    await job("enrich_github", { domain: "a.example" }, "leased");
    await job("enrich_pages", { domain: "a.example" });
    await job("enrich_http", { domain: "a.example" });
    await job("enrich_subdomains", { domain: "a.example" });
    await job("enrich_whois", { domain: "a.example" });

    const { enrich } = (await queueStages(db)).stages;
    expect(enrich.waiting).toBe(7);
    expect(enrich.running).toBe(1);
    const labels = Object.fromEntries(enrich.groups.map((g) => [g.key, g.label]));
    expect(labels).toEqual({
      enrich_dns: "DNS",
      enrich_http: "HTTP",
      enrich_subdomains: "Subdomains",
      enrich_pages: "Pages",
      enrich_jobs: "Job posts",
      enrich_github: "GitHub",
      enrich_whois: "enrich_whois",
    });
    expect(enrich.groups[0]).toMatchObject({ label: "DNS", waiting: 2 });
  });

  test("queued and running embed jobs show in enrich as Embeddings", async () => {
    await job("embed_texts", { model: "m", texts: ["a"] });
    await job("embed_texts", { model: "m", texts: ["b"] }, "leased");

    const { enrich } = (await queueStages(db)).stages;
    expect(enrich.groups).toEqual([
      { key: "embed_texts", label: "Embeddings", waiting: 1, running: 1 },
    ]);
  });

  test("the queue counts queued facts steps", async () => {
    await job("wikidata_lookup", { domain: "a.example" }, "queued", { flowNode: "wikidata" });
    await job("web_search", { query: "a" }, "queued", { flowNode: "search" });
    await job("web_search", { query: "b" }, "leased", { flowNode: "search" });
    await job("llm_extract", { documents: [] }, "queued", { flowNode: "pages" });
    await job("llm_extract", { documents: [] }, "queued", { flowNode: "search-remote" });
    // A posts search is not a facts step.
    await job("web_search", { query: "c" }, "queued", { flowNode: "search_posts" });

    const { enrich } = (await queueStages(db)).stages;
    expect(enrich.waiting).toBe(4);
    expect(enrich.running).toBe(1);
    expect(enrich.groups.map(({ label, waiting, running }) => [label, waiting, running])).toEqual([
      ["Facts model", 2, 0],
      ["Web search", 1, 1],
      ["Wikidata", 1, 0],
    ]);
  });

  test("queued research and traits show as stages", async () => {
    await job("research", { model: {} }, "queued", { flowNode: "research" });
    await job("traits", { model: {} }, "queued", { flowNode: "traits" });

    const { enrich } = (await queueStages(db)).stages;
    expect(enrich.groups.map(({ label, waiting, running }) => [label, waiting, running])).toEqual([
      ["Research", 1, 0],
      ["Traits", 1, 0],
    ]);
  });

  test("groups with equal waiting counts are ordered by label", async () => {
    await job("enrich_jobs", { domain: "a.example" });
    await job("enrich_dns", { domain: "a.example" });
    await job("enrich_github", { domain: "a.example" });

    const { enrich } = (await queueStages(db)).stages;
    expect(enrich.groups.map((g) => g.label)).toEqual(["DNS", "GitHub", "Job posts"]);
  });

  test("fit groups by the service name", async () => {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    await job("qualify_fit", fitPayload(a, "Own your stack"));
    await job("qualify_fit", fitPayload(a, "Own your stack"), "leased");
    await job("qualify_fit", fitPayload(b, "Data sovereignty"));

    const { fit } = (await queueStages(db)).stages;
    expect(fit.waiting).toBe(2);
    expect(fit.running).toBe(1);
    expect(fit.groups.map(({ label, waiting, running }) => [label, waiting, running])).toEqual([
      ["Data sovereignty", 1, 0],
      ["Own your stack", 1, 1],
    ]);
  });

  test("ping, other types and finished jobs are not counted", async () => {
    await job("ping", { message: "hi" });
    await job("something_else", {});
    await job("enrich_dns", { domain: "a.example" }, "done");
    await job("enrich_dns", { domain: "b.example" }, "failed");

    const { stages } = await queueStages(db);
    expect([stages.ingest, stages.enrich, stages.fit].map((s) => s.waiting + s.running)).toEqual([
      0, 0, 0,
    ]);
  });

  test("the oldest waiting job is the earliest of its run_after and created_at, whichever is later", async () => {
    await job("enrich_dns", { domain: "a.example" }, "queued", {
      createdAt: ago(60 * MIN_MS),
      runAfter: ago(30 * MIN_MS),
    });
    await job("enrich_dns", { domain: "b.example" }, "queued", {
      createdAt: ago(20 * MIN_MS),
      runAfter: ago(50 * MIN_MS),
    });
    await job("enrich_dns", { domain: "c.example" }, "leased", { createdAt: ago(300 * MIN_MS) });

    const { enrich } = (await queueStages(db)).stages;
    expect(enrich.oldestWaitingSince).toBe(ago(30 * MIN_MS).toISOString());
  });

  test("a stage's oldest wait is the earliest across its groups, not the last group's", async () => {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const c = crypto.randomUUID();
    const at = (m: number) => ({ createdAt: ago(m * MIN_MS) });
    await job("qualify_fit", fitPayload(a, "Alpha"), "queued", at(5));
    await job("qualify_fit", fitPayload(a, "Alpha"), "queued", at(6));
    await job("qualify_fit", fitPayload(b, "Beta"), "queued", at(90));
    await job("qualify_fit", fitPayload(c, "Gamma"), "leased", at(500));

    const { fit } = (await queueStages(db)).stages;
    expect(fit.groups.map((g) => g.label)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(fit.oldestWaitingSince).toBe(ago(90 * MIN_MS).toISOString());
  });

  test("a job whose run_after is in the future still counts as waiting", async () => {
    await job("enrich_dns", { domain: "a.example" }, "queued", {
      runAfter: new Date(Date.now() + 3_600_000),
    });
    expect((await queueStages(db)).stages.enrich.waiting).toBe(1);
  });

  test("ready counts the leads in status ready", async () => {
    await lead("one.example", "ready");
    await lead("two.example", "ready");
    await lead("three.example", "new");
    await lead("four.example", "new", "below_cutoff");

    expect((await queueStages(db)).ready).toBe(2);
  });
});

describe("queueStages re-evaluation backlog", () => {
  test("the queue reports companies waiting for re-evaluation and the oldest wait", async () => {
    expect((await queueStages(db)).reevaluation).toEqual({
      waiting: 0,
      oldestWaitingSince: null,
    });
    const ids: string[] = [];
    for (const domain of ["a.example", "b.example", "c.example"]) {
      const [row] = await db
        .insert(companies)
        .values({ domain, name: domain })
        .returning({ id: companies.id });
      if (!row) throw new Error("company not created");
      ids.push(row.id);
    }
    const [a, b, c] = ids as [string, string, string];
    await db.transaction((tx) => requestReevaluation(tx, a, ago(10 * MIN_MS)));
    await db.transaction((tx) => requestReevaluation(tx, b, ago(3 * MIN_MS)));
    await db.transaction((tx) => requestReevaluation(tx, c, ago(30 * MIN_MS)));
    await db.update(reevaluations).set({ done: 1 }).where(eq(reevaluations.companyId, c));

    expect((await queueStages(db)).reevaluation).toEqual({
      waiting: 2,
      oldestWaitingSince: ago(10 * MIN_MS).toISOString(),
    });
  });
});

describe("GET /pipelines/queue", () => {
  test("returns the stages and the ready count", async () => {
    const { app, db: appDb } = await testApp({ now: () => now });
    db = appDb;
    await job("enrich_dns", { domain: "a.example" });

    const res = await app.request("/pipelines/queue");
    expect(res.status).toBe(200);
    const body = (await res.json()) as QueueStages;
    expect(body.stages.enrich.groups).toEqual([
      { key: "enrich_dns", label: "DNS", waiting: 1, running: 0 },
    ]);
    expect(body.ready).toBe(0);
  });
});
