import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type PostItem, PostsNodeDataSchema } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  type CitationSnapshot,
  companies,
  companyPages,
  fits,
  flowResults,
  issues,
  jobs,
  leads,
  reevaluations,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
} from "../src/db/schema";
import { sweepPosts } from "../src/enrich/retention";
import { enqueueStep } from "../src/flows/enqueue";
import { mergePosts } from "../src/flows/posts";
import { issueRecorder, noIssues } from "../src/issues/record";
import { assessCompany } from "../src/leads/assess";
import { enqueueFit } from "../src/qualify/enqueue";
import { putLeadSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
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
const t = new Date("2026-12-01T10:00:00.000Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(t.getTime() + days * DAY);
const ctx = { logger: silentLogger, issues: noIssues, afterCommit: () => {} };

async function createCompany(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, statusAt: t, rulesEvaluatedAt: at(-1) });
  return row;
}

const postUrl = (domain: string, slug: string) => `https://${domain}/blog/${slug}`;

/** Stores a `post` signal of the company observed at `observedAt`, published at `publishedAt` when given; returns its key. */
async function addPost(
  companyId: string,
  url: string,
  { observedAt, publishedAt }: { observedAt: Date; publishedAt?: Date },
): Promise<string> {
  const key = `post:${url}`;
  await db.insert(signals).values({
    companyId,
    step: "posts",
    type: "post",
    url,
    key,
    strength: "weak",
    observedAt,
    value: {
      platform: "blog",
      title: "A post",
      role: "company",
      ...(publishedAt ? { publishedAt: publishedAt.toISOString() } : {}),
    },
  });
  return key;
}

const postUrls = async (companyId: string) =>
  (
    await db
      .select({ url: signals.url })
      .from(signals)
      .where(and(eq(signals.companyId, companyId), eq(signals.type, "post")))
      .orderBy(asc(signals.url))
  ).map((r) => r.url);

function item(url: string, publishedAt?: Date): PostItem {
  return {
    url,
    title: "A post",
    text: "Text of a post",
    ...(publishedAt ? { publishedAt: publishedAt.toISOString() } : {}),
    platform: "blog",
    companyFeed: true,
  };
}

async function createService() {
  const [service] = await db
    .insert(services)
    .values({
      slug: "mail",
      name: "Mail",
      pitch: "p",
      active: true,
      activatedAt: ACTIVATED_AT,
      llmThreshold: 0,
    })
    .returning();
  if (!service) throw new Error("service not created");
  return service;
}

/** A post citation snapshot published at `publishedAt` when given, observed at `observedAt`. */
function postSnapshot(
  url: string,
  { observedAt, publishedAt }: { observedAt: Date; publishedAt?: Date },
): CitationSnapshot {
  return {
    source: "signal",
    key: `post:${url}`,
    type: "post",
    step: "posts",
    strength: "weak",
    value: {
      platform: "blog",
      title: "A post",
      role: "company",
      ...(publishedAt ? { publishedAt: publishedAt.toISOString() } : {}),
    },
    url,
    observedAt: observedAt.toISOString(),
    firstSeenAt: observedAt.toISOString(),
  };
}

const currentFits = (companyId: string) =>
  db
    .select({ citations: fits.citations, staleAt: fits.staleAt })
    .from(fits)
    .where(and(eq(fits.companyId, companyId), sql`${fits.supersededAt} IS NULL`));

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("post retention", () => {
  test("posts published before the retention window are deleted and newer ones stay", async () => {
    const loman = await createCompany();
    const old = postUrl("loman.example", "old");
    const fresh = postUrl("loman.example", "fresh");
    await addPost(loman.id, old, { observedAt: at(-1), publishedAt: at(-366) });
    await addPost(loman.id, fresh, { observedAt: at(-1), publishedAt: at(-364) });

    expect(await sweepPosts(db, t)).toBe(1);

    expect(await postUrls(loman.id)).toEqual([fresh]);
  });

  test("a post without a publication date ages from its observation", async () => {
    const loman = await createCompany();
    const old = postUrl("loman.example", "old");
    const fresh = postUrl("loman.example", "fresh");
    await addPost(loman.id, old, { observedAt: at(-366) });
    await addPost(loman.id, fresh, { observedAt: at(-364) });

    expect(await sweepPosts(db, t)).toBe(1);

    expect(await postUrls(loman.id)).toEqual([fresh]);
  });

  test("the first-seen row, the flag and the fit citation snapshot of a deleted post go with it, and the fit's other snapshots stay", async () => {
    const loman = await createCompany();
    const oldKey = await addPost(loman.id, postUrl("loman.example", "old"), {
      observedAt: at(-400),
    });
    const freshKey = await addPost(loman.id, postUrl("loman.example", "fresh"), {
      observedAt: at(-10),
    });
    await db.insert(signalFirstSeen).values([
      { companyId: loman.id, key: oldKey, firstSeenAt: at(-400) },
      { companyId: loman.id, key: freshKey, firstSeenAt: at(-10) },
    ]);
    await db.insert(signalFlags).values([
      { companyId: loman.id, signalKey: oldKey, signalType: "post" },
      { companyId: loman.id, signalKey: freshKey, signalType: "post" },
    ]);
    const [service] = await db
      .insert(services)
      .values({ slug: "mail", name: "Mail", pitch: "p" })
      .returning();
    const snapshot = (key: string): CitationSnapshot => ({
      source: "signal",
      key,
      type: "post",
      step: "posts",
      strength: "weak",
      value: { platform: "blog", title: "A post", role: "company" },
      url: key.slice("post:".length),
      observedAt: at(-10).toISOString(),
      firstSeenAt: at(-10).toISOString(),
    });
    const page: CitationSnapshot = {
      source: "page",
      key: "page:https://loman.example/about",
      url: "https://loman.example/about",
      kind: "about",
      excerpt: "Loman sells to New England.",
      fetchedAt: at(-5).toISOString(),
    };
    await insertFit(db, {
      companyId: loman.id,
      serviceId: service?.id as string,
      score: 70,
      rationale: [],
      disqualifiers: [],
      citations: [snapshot(oldKey), page, snapshot(freshKey)],
      ruleScore: 0,
      model: "m",
      promptVersion: "qualify-v3",
    });

    await sweepPosts(db, t);

    const seen = await db
      .select({ key: signalFirstSeen.key })
      .from(signalFirstSeen)
      .where(eq(signalFirstSeen.companyId, loman.id));
    expect(seen).toEqual([{ key: freshKey }]);
    const flags = await db
      .select({ key: signalFlags.signalKey })
      .from(signalFlags)
      .where(eq(signalFlags.companyId, loman.id));
    expect(flags).toEqual([{ key: freshKey }]);
    const [fit] = await db.select({ citations: fits.citations }).from(fits);
    expect(fit?.citations).toEqual([page, snapshot(freshKey)]);
  });

  test("a flagged post removed by retention still counts as flagged in the lead score", async () => {
    const loman = await createCompany();
    const service = await createService();
    const oldKey = await addPost(loman.id, postUrl("loman.example", "old"), {
      observedAt: at(-400),
    });
    const freshKey = await addPost(loman.id, postUrl("loman.example", "fresh"), {
      observedAt: at(-10),
    });
    await db
      .insert(signalFlags)
      .values({ companyId: loman.id, signalKey: oldKey, signalType: "post" });
    await db.insert(ruleResults).values({
      companyId: loman.id,
      serviceId: service.id,
      score: 30,
      passed: true,
      disqualified: false,
      matches: [],
      rulesUpdatedAt: t,
      evaluatedAt: t,
    });
    await insertFit(
      db,
      {
        companyId: loman.id,
        serviceId: service.id,
        score: 80,
        rationale: [{ text: "Writes about mail.", citationKeys: [oldKey, freshKey] }],
        createdAt: at(-1),
      },
      { flagged: [oldKey] },
    );
    const fitValue = async () =>
      (await assessCompany(db, loman.id, t))?.breakdown.find((f) => f.name === "fit")?.value;
    expect(await fitValue()).toBe(40);
    const before = await assessCompany(db, loman.id, t);

    expect(await sweepPosts(db, t)).toBe(1);

    expect(await db.select().from(signalFlags).where(eq(signalFlags.companyId, loman.id))).toEqual(
      [],
    );
    expect(await fitValue()).toBe(40);
    expect((await assessCompany(db, loman.id, t))?.score).toBe(before?.score as number);
  });

  test("an old post item leaves flow_results and a fresh one stays, and a posts merge afterwards does not bring it back", async () => {
    await putLeadSettings(db, { postRetentionDays: 30 });
    const loman = await createCompany();
    const old = postUrl("loman.example", "old");
    const fresh = postUrl("loman.example", "fresh");
    const undated = postUrl("loman.example", "undated");
    await addPost(loman.id, old, { observedAt: at(-40), publishedAt: at(-40) });
    await addPost(loman.id, fresh, { observedAt: at(-10), publishedAt: at(-10) });
    await addPost(loman.id, undated, { observedAt: at(-40) });
    await db.insert(flowResults).values([
      {
        companyId: loman.id,
        node: "feeds",
        data: { items: [item(old, at(-40)), item(fresh, at(-10))] },
        landedAt: at(-5),
      },
      { companyId: loman.id, node: "hn", data: { items: [item(undated)] }, landedAt: at(-40) },
    ]);

    expect(await sweepPosts(db, t)).toBe(2);

    const rows = await db
      .select({ node: flowResults.node, data: flowResults.data })
      .from(flowResults)
      .where(eq(flowResults.companyId, loman.id));
    expect(rows.map((r) => r.node)).toEqual(["feeds"]);
    expect(PostsNodeDataSchema.parse(rows[0]?.data).items.map((i) => i.url)).toEqual([fresh]);

    await db.transaction((tx) => mergePosts(tx, loman, t, ctx));
    expect(await postUrls(loman.id)).toEqual([fresh]);
  });

  test("an old posts search page is deleted", async () => {
    const loman = await createCompany();
    const page = (url: string, fields: Partial<typeof companyPages.$inferInsert>) => ({
      companyId: loman.id,
      url,
      kind: "search" as const,
      text: "",
      source: "search" as const,
      ...fields,
    });
    await db.insert(companyPages).values([
      page("https://news.example/old", {
        purpose: "posts",
        publishedAt: at(-366),
        fetchedAt: at(-1),
      }),
      page("https://news.example/undated", { purpose: "posts", fetchedAt: at(-366) }),
      page("https://news.example/fresh", {
        purpose: "posts",
        publishedAt: at(-10),
        fetchedAt: at(-400),
      }),
      page("https://news.example/company", {
        purpose: "company",
        publishedAt: at(-400),
        fetchedAt: at(-400),
      }),
      {
        companyId: loman.id,
        url: "https://loman.example/about",
        kind: "about",
        text: "About",
        fetchedAt: at(-400),
      },
    ]);

    await sweepPosts(db, t);

    const left = await db
      .select({ url: companyPages.url })
      .from(companyPages)
      .orderBy(asc(companyPages.url));
    expect(left.map((p) => p.url)).toEqual([
      "https://loman.example/about",
      "https://news.example/company",
      "https://news.example/fresh",
    ]);
  });

  test("retention that deletes a post signal marks the company, and its pass re-evaluates it and marks its prospect's fit stale", async () => {
    const loman = await createCompany();
    const biff = await createCompany("biff.example");
    const service = await createService();
    await insertFit(db, {
      companyId: loman.id,
      serviceId: service.id,
      createdAt: at(-1),
      mergeSeq: 0,
    });
    await addPost(loman.id, postUrl("loman.example", "old"), { observedAt: at(-400) });
    await addPost(loman.id, postUrl("loman.example", "fresh"), { observedAt: at(-10) });
    await addPost(biff.id, postUrl("biff.example", "fresh"), { observedAt: at(-10) });

    await sweepPosts(db, t);

    const marks = await db
      .select({ companyId: reevaluations.companyId, requested: reevaluations.requested })
      .from(reevaluations);
    expect(marks).toEqual([{ companyId: loman.id, requested: 1 }]);
    expect((await currentFits(loman.id)).map((f) => f.staleAt)).toEqual([null]);

    expect(await drainReevaluations(db, at(1))).toBe(1);
    expect((await currentFits(loman.id)).map((f) => f.staleAt)).toEqual([at(1)]);
    const [lead] = await db
      .select({ evaluatedAt: leads.rulesEvaluatedAt })
      .from(leads)
      .where(eq(leads.companyId, loman.id));
    expect(lead?.evaluatedAt).toEqual(at(1));
  });

  test("a retention sweep and a posts landing on the same company do not deadlock", async () => {
    await putLeadSettings(db, { postRetentionDays: 30 });
    const workerId = (await createWorkerToken(db, "w1")).id;
    const loman = await createCompany();
    const old = postUrl("loman.example", "old");
    const fresh = postUrl("loman.example", "fresh");
    await addPost(loman.id, old, { observedAt: at(-40), publishedAt: at(-40) });
    await db.transaction((tx) =>
      enqueueStep(
        tx,
        loman,
        "feeds",
        "feed_fetch",
        { urls: ["https://loman.example/feed"], maxFeeds: 3, maxItems: 10 },
        t,
      ),
    );
    const [step] = await claimFor(db, workerId, [...JOBS.feed_fetch.requires], 1, 60, { now: t });
    if (!step) throw new Error("feeds step not claimed");

    const gate = await heldTransaction(db, (tx) =>
      tx.select().from(companies).where(eq(companies.id, loman.id)).for("update"),
    );
    const swept = sweepPosts(db, t);
    const landed = completeJob(
      db,
      step,
      { items: [item(old, at(-40)), item(fresh, at(-10))] },
      {
        now: t,
      },
    );
    await lockWaits(db, 2, Promise.race([swept, landed]));
    gate.release();
    await gate.done;

    const [, outcome] = await Promise.all([swept, landed]);
    expect(outcome).toBe("ok");
    await drainReevaluations(db, t);
    expect(await postUrls(loman.id)).toEqual([fresh]);
  });

  test("a retention sweep and a posts search landing holding an old posts page both commit", async () => {
    const workerId = (await createWorkerToken(db, "w1")).id;
    const loman = await createCompany();
    const old = "https://news.example/old";
    const fresh = "https://news.example/fresh";
    await db.insert(companyPages).values({
      companyId: loman.id,
      url: old,
      kind: "search",
      source: "search",
      purpose: "posts",
      text: "",
      publishedAt: at(-400),
      fetchedAt: at(-400),
    });
    await db.insert(flowResults).values({
      companyId: loman.id,
      node: "search_posts",
      data: { items: [item(old, at(-400))] },
      jobId: null,
      landedAt: at(-400),
    });
    const query = { query: "Loman", maxResults: 5, timeRange: "year", excludeDomains: [] };
    await db.transaction((tx) => enqueueStep(tx, loman, "search_posts", "search_tavily", query, t));
    const [step] = await claimFor(db, workerId, [...JOBS.search_tavily.requires], 1, 60, {
      now: t,
    });
    if (!step) throw new Error("posts search step not claimed");
    // An uncommitted page at the landing's new URL holds the landing after it locked the old page.
    const gate = await heldTransaction(db, (tx) =>
      tx.insert(companyPages).values({
        companyId: loman.id,
        url: fresh,
        kind: "search",
        source: "search",
        purpose: "posts",
        text: "",
        publishedAt: at(-1),
        fetchedAt: t,
      }),
    );
    const recorder = issueRecorder(db, silentLogger, () => t);

    try {
      const landed = completeJob(
        db,
        step,
        {
          results: [{ url: fresh, title: "Fresh", snippet: "", text: "", score: 0.5 }],
          credits: 1,
        },
        { now: t },
      );
      await lockWaits(db, 1, landed);
      const swept = sweepPosts(db, t, undefined, recorder);
      await lockWaits(db, 2, Promise.race([swept, landed]));
      gate.release();
      await gate.done;

      const [, outcome] = await Promise.all([swept, landed]);
      expect(outcome).toBe("ok");
    } finally {
      gate.release();
    }
    expect(await db.select().from(issues)).toEqual([]);
    const pages = await db
      .select({ url: companyPages.url })
      .from(companyPages)
      .where(eq(companyPages.companyId, loman.id));
    expect(pages.map((p) => p.url)).toEqual([fresh]);
  });

  test("a landing does not bring back a post older than the retention period and queues no refit", async () => {
    await putLeadSettings(db, { postRetentionDays: 30 });
    const workerId = (await createWorkerToken(db, "w1")).id;
    const loman = await createCompany();
    const service = await createService();
    await insertFit(db, {
      companyId: loman.id,
      serviceId: service.id,
      score: 70,
      rationale: [],
      disqualifiers: [],
      citations: [],
      ruleScore: 0,
      model: "m",
      promptVersion: "qualify-v3",
      createdAt: at(-1),
    });
    await db.transaction((tx) =>
      enqueueStep(
        tx,
        loman,
        "feeds",
        "feed_fetch",
        { urls: ["https://loman.example/feed"], maxFeeds: 3, maxItems: 10 },
        t,
      ),
    );
    const [step] = await claimFor(db, workerId, [...JOBS.feed_fetch.requires], 1, 60, { now: t });
    if (!step) throw new Error("feeds step not claimed");

    const old = postUrl("loman.example", "old");
    expect(await completeJob(db, step, { items: [item(old, at(-40))] }, { now: t })).toBe("ok");
    await drainReevaluations(db, t);

    expect(await postUrls(loman.id)).toEqual([]);
    expect((await currentFits(loman.id)).map((f) => f.staleAt)).toEqual([null]);
  });

  test("a fit in flight that cites a deleted post is stale after the pass", async () => {
    const workerId = (await createWorkerToken(db, "w1")).id;
    const loman = await createCompany();
    const service = await createService();
    const old = postUrl("loman.example", "old");
    await addPost(loman.id, old, { observedAt: at(-400) });
    await db.transaction((tx) =>
      enqueueFit(tx, loman.id, service.id, new Date(t.getTime() - 600_000), {
        priority: 0,
        expedite: false,
        trigger: "first",
      }),
    );
    const [job] = await claimFor(
      db,
      workerId,
      ["llm:ollama:qwen3:32b", "job:qualify_fit"],
      1,
      3600,
      { now: new Date(t.getTime() - 600_000) },
    );
    if (!job) throw new Error("fit job not claimed");

    expect(await sweepPosts(db, t)).toBe(1);

    const output = {
      rationale: [{ text: "Writes about mail.", citations: ["s1"] }],
      disqualifiers: [],
      score: 72,
    };
    expect(await completeJob(db, job, { output }, { now: t })).toBe("ok");
    await drainReevaluations(db, t);
    expect((await currentFits(loman.id)).map((f) => f.staleAt)).toEqual([t]);
  });

  test("a fit's post snapshots older than the window go by their own date even when the post left the signals", async () => {
    const loman = await createCompany();
    const service = await createService();
    const published = postSnapshot(postUrl("loman.example", "published"), {
      observedAt: at(-10),
      publishedAt: at(-400),
    });
    const observed = postSnapshot(postUrl("loman.example", "observed"), { observedAt: at(-400) });
    const fresh = postSnapshot(postUrl("loman.example", "fresh"), {
      observedAt: at(-400),
      publishedAt: at(-10),
    });
    await insertFit(db, {
      companyId: loman.id,
      serviceId: service.id,
      score: 70,
      rationale: [],
      disqualifiers: [],
      citations: [published, observed, fresh],
      ruleScore: 0,
      model: "m",
      promptVersion: "qualify-v3",
    });

    expect(await sweepPosts(db, t)).toBe(0);

    expect((await currentFits(loman.id)).map((f) => f.citations)).toEqual([[fresh]]);
  });

  test("an old done or failed step job keeps its row and loses its payload and result; a queued, leased or newer job keeps both", async () => {
    const job = (type: string, status: string, updatedAt: Date): typeof jobs.$inferInsert => ({
      type,
      status,
      updatedAt,
      payload: { text: "page text" },
      result: status === "done" ? { items: ["post"] } : null,
      maxAttempts: 3,
    });
    const inserted = await db
      .insert(jobs)
      .values([
        job("feed_fetch", "done", at(-366)),
        job("hn_search", "done", at(-366)),
        job("search_tavily", "done", at(-366)),
        job("llm_extract", "done", at(-366)),
        job("feed_fetch", "queued", at(-366)),
        job("hn_search", "leased", at(-366)),
        job("search_tavily", "done", at(-364)),
        job("qualify_fit", "done", at(-366)),
        job("llm_extract", "failed", at(-366)),
      ])
      .returning({ id: jobs.id });

    await sweepPosts(db, t);

    const rows = await db
      .select({ id: jobs.id, payload: jobs.payload, result: jobs.result })
      .from(jobs);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const state = inserted.map(({ id }) => {
      const row = byId.get(id);
      return { payload: row?.payload, result: row?.result };
    });
    const blank = { payload: {}, result: null };
    const kept = { payload: { text: "page text" }, result: { items: ["post"] } };
    expect(state).toEqual([
      blank,
      blank,
      blank,
      blank,
      { payload: { text: "page text" }, result: null },
      { payload: { text: "page text" }, result: null },
      kept,
      kept,
      blank,
    ]);
  });

  test("at most the limit of companies are swept in one tick and the next tick takes the rest", async () => {
    const domains = ["charley.example", "biff.example", "happy.example"];
    const ids = new Map<string, string>();
    for (const domain of domains) {
      const company = await createCompany(domain);
      ids.set(domain, company.id);
      await addPost(company.id, postUrl(domain, "old"), { observedAt: at(-400) });
    }

    expect(await sweepPosts(db, t, 2)).toBe(2);
    expect(await postUrls(ids.get("biff.example") as string)).toEqual([]);
    expect(await postUrls(ids.get("charley.example") as string)).toEqual([]);
    expect(await postUrls(ids.get("happy.example") as string)).toHaveLength(1);

    expect(await sweepPosts(db, t, 2)).toBe(1);
    expect(await postUrls(ids.get("happy.example") as string)).toEqual([]);
  });

  test("signals of other types are never deleted", async () => {
    const loman = await createCompany();
    await db.insert(signals).values({
      companyId: loman.id,
      step: "http",
      type: "tech",
      url: "https://loman.example/",
      key: "tech:react",
      strength: "weak",
      observedAt: at(-4000),
      value: { name: "React" },
    });

    expect(await sweepPosts(db, t)).toBe(0);

    const left = await db
      .select({ key: signals.key })
      .from(signals)
      .where(sql`${signals.companyId} = ${loman.id}`);
    expect(left).toEqual([{ key: "tech:react" }]);
  });
});
