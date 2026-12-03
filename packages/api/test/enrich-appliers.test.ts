import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type JobType, type Signal } from "@willy/shared";
import { and, eq, getTableColumns, inArray } from "drizzle-orm";
import { companyDetail } from "../src/companies/detail";
import type { Db } from "../src/db/client";
import { companies, companyPages, jobs, signalFirstSeen, signals } from "../src/db/schema";
import { complete, enqueue } from "../src/jobs/queue";
import { completedSteps } from "../src/rules/evaluate";
import { createWorkerToken } from "../src/workers/tokens";
import { applierOf, claimFor, heldTransaction, lockWaits, resetDb, testDb } from "./helpers";

let db: Db;
let workerId: string;
let t: Date;

const OBSERVED = "2026-12-01T09:00:00.000Z";

function sig(step: Signal["step"], type: "tech" | "mx_provider" | "page", value: string): Signal {
  const base = { step, url: "https://acme.com", observedAt: OBSERVED, strength: "medium" as const };
  if (type === "tech") return { ...base, type, value: { name: value } };
  if (type === "mx_provider") return { ...base, type, value: { provider: value } };
  return { ...base, type, value: { kind: "security", title: value } };
}

async function createCompany(domain: string, name: string) {
  const [row] = await db.insert(companies).values({ domain, name }).returning();
  if (!row) throw new Error("company not created");
  return row;
}

/** Enqueues, claims and completes one job of `type`; returns the job id. */
async function runStep<T extends JobType>(type: T, payload: unknown, result: unknown) {
  const step = type.replace("enrich_", "");
  const domain = (payload as { domain: string }).domain;
  const { id } = await enqueue(db, type, payload, {
    now: t,
    idempotencyKey: `enrich:${step}:${domain}`,
  });
  const caps = [...JOBS[type].requires];
  const claimed = await claimFor(db, workerId, caps, 10, 60, { now: t });
  const job = claimed.find((j) => j.id === id);
  if (!job) throw new Error(`${type} not claimed`);
  expect(await complete(db, job.id, job.leaseToken, result, applierOf(type), { now: t })).toBe(
    "ok",
  );
  return id;
}

/** The company's signals, each with its key's first-seen time. */
async function signalsOf(companyId: string) {
  const rows = await db
    .select({ ...getTableColumns(signals), firstSeenAt: signalFirstSeen.firstSeenAt })
    .from(signals)
    .leftJoin(
      signalFirstSeen,
      and(eq(signalFirstSeen.companyId, signals.companyId), eq(signalFirstSeen.key, signals.key)),
    )
    .where(eq(signals.companyId, companyId));
  return rows.sort((a, b) => a.step.localeCompare(b.step) || a.type.localeCompare(b.type));
}

async function queued() {
  return db
    .select({ type: jobs.type, key: jobs.idempotencyKey, payload: jobs.payload })
    .from(jobs)
    .where(eq(jobs.status, "queued"))
    .orderBy(jobs.idempotencyKey);
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  t = new Date("2026-12-01T10:00:00Z");
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("enrichment appliers", () => {
  test("http result stores signals and queues pages", async () => {
    const acme = await createCompany("acme.com", "Acme");
    const jobId = await runStep(
      "enrich_http",
      { domain: "acme.com" },
      {
        signals: [sig("http", "tech", "Next.js"), sig("dns", "mx_provider", "Google")],
        finalUrl: "https://www.acme.com/",
      },
    );

    expect(await signalsOf(acme.id)).toEqual([
      expect.objectContaining({
        step: "http",
        type: "tech",
        value: { name: "Next.js" },
        url: "https://acme.com",
        strength: "medium",
        observedAt: new Date(OBSERVED),
        jobId,
      }),
    ]);
    const [row] = await db.select().from(companies).where(eq(companies.id, acme.id));
    expect(row?.lastEnrichedAt).toEqual(t);
    expect(await queued()).toEqual([
      {
        type: "enrich_pages",
        key: "enrich:pages:acme.com",
        payload: { domain: "acme.com", baseUrl: "https://www.acme.com/" },
      },
    ]);
  });

  test("http result without a final URL ends the chain", async () => {
    const acme = await createCompany("acme.com", "Acme");
    await runStep("enrich_http", { domain: "acme.com" }, { signals: [], finalUrl: null });

    expect(await queued()).toEqual([]);
    const [row] = await db.select().from(companies).where(eq(companies.id, acme.id));
    expect(row?.lastEnrichedAt).toEqual(t);
  });

  test("pages result stores sitemap pages beside the home page's", async () => {
    const acme = await createCompany("acme.com", "Acme");
    const home = Array.from({ length: 10 }, (_, i) => ({
      url: `https://acme.com/h${i}`,
      kind: "home" as const,
      text: "h",
    }));
    const sitemap = Array.from({ length: 10 }, (_, i) => ({
      url: `https://acme.com/s${i}`,
      kind: "sitemap" as const,
      text: "s",
    }));

    await runStep(
      "enrich_pages",
      { domain: "acme.com", baseUrl: "https://acme.com" },
      { signals: [], pages: [...home, ...sitemap], links: { careers: [], github: [] } },
    );

    const rows = await db.select().from(companyPages).where(eq(companyPages.companyId, acme.id));
    expect(rows.filter((r) => r.kind === "sitemap")).toHaveLength(10);
    expect(rows).toHaveLength(20);
  });

  test("pages result stores page text and queues the three follow-ups with links and the run's wikidata, search, pages, feeds and hn steps", async () => {
    const acme = await createCompany("acme.com", "Acme");
    await db
      .insert(companyPages)
      .values({ companyId: acme.id, url: "https://acme.com/old", kind: "about", text: "old" });

    await runStep(
      "enrich_pages",
      { domain: "acme.com", baseUrl: "https://acme.com" },
      {
        signals: [sig("pages", "page", "Security")],
        pages: [
          { url: "https://acme.com/", kind: "home", text: "Welcome" },
          { url: "https://acme.com/security", kind: "security", text: "We are SOC 2" },
        ],
        links: {
          careers: ["https://jobs.lever.co/acme"],
          github: ["https://github.com/acme"],
        },
      },
    );

    const pages = await db
      .select({
        companyId: companyPages.companyId,
        url: companyPages.url,
        kind: companyPages.kind,
        text: companyPages.text,
        fetchedAt: companyPages.fetchedAt,
      })
      .from(companyPages)
      .where(eq(companyPages.companyId, acme.id));
    expect(pages.sort((a, b) => a.url.localeCompare(b.url))).toEqual([
      { companyId: acme.id, url: "https://acme.com/", kind: "home", text: "Welcome", fetchedAt: t },
      {
        companyId: acme.id,
        url: "https://acme.com/security",
        kind: "security",
        text: "We are SOC 2",
        fetchedAt: t,
      },
    ]);
    expect(await signalsOf(acme.id)).toMatchObject([{ step: "pages", type: "page" }]);
    expect(await queued()).toEqual([
      {
        type: "enrich_github",
        key: "enrich:github:acme.com",
        payload: { domain: "acme.com", name: "Acme", githubLinks: ["https://github.com/acme"] },
      },
      {
        type: "enrich_jobs",
        key: "enrich:jobs:acme.com",
        payload: { domain: "acme.com", name: "Acme", careersLinks: ["https://jobs.lever.co/acme"] },
      },
      {
        type: "enrich_subdomains",
        key: "enrich:subdomains:acme.com",
        payload: { domain: "acme.com" },
      },
      {
        type: "feed_fetch",
        key: "flow:feeds:acme.com",
        payload: {
          urls: [
            "https://acme.com/feed",
            "https://acme.com/rss.xml",
            "https://acme.com/atom.xml",
            "https://acme.com/blog/feed",
          ],
          maxFeeds: 3,
          maxItems: 10,
        },
      },
      {
        type: "hn_search",
        key: "flow:hn:acme.com",
        payload: { domain: "acme.com", max: 10 },
      },
      {
        type: "llm_extract",
        key: "flow:pages:acme.com",
        payload: expect.objectContaining({
          documents: [{ ref: "d1", url: "https://acme.com/", text: "Welcome" }],
        }),
      },
      {
        type: "search_tavily",
        key: "flow:search:acme.com",
        payload: {
          query: '"Acme" acme.com company employees headquarters founded',
          maxResults: 5,
          excludeDomains: ["acme.com"],
        },
      },
      {
        type: "wikidata_lookup",
        key: "flow:wikidata:acme.com",
        payload: { domain: "acme.com" },
      },
    ]);
  });

  test("a redirect to another site ends the chain", async () => {
    await createCompany("acme.com", "Acme");
    await runStep(
      "enrich_http",
      { domain: "acme.com" },
      { signals: [], finalUrl: "https://linktr.ee/acme" },
    );
    expect(await queued()).toEqual([]);
  });

  test("a second pages run gives a still-queued github job the new links", async () => {
    await createCompany("acme.com", "Acme");
    const pages = (github: string[]) => ({
      signals: [],
      pages: [],
      links: { careers: [], github },
    });
    const payload = { domain: "acme.com", baseUrl: "https://acme.com" };
    await runStep("enrich_pages", payload, pages(["https://github.com/acme"]));
    await runStep("enrich_pages", payload, pages(["https://github.com/acme-hq"]));

    const github = (await queued()).filter((j) => j.type === "enrich_github");
    expect(github).toEqual([
      {
        type: "enrich_github",
        key: "enrich:github:acme.com",
        payload: { domain: "acme.com", name: "Acme", githubLinks: ["https://github.com/acme-hq"] },
      },
    ]);
  });

  test("re-enrichment replaces a step's signals but keeps other steps'", async () => {
    const acme = await createCompany("acme.com", "Acme");
    await runStep(
      "enrich_dns",
      { domain: "acme.com" },
      { signals: [sig("dns", "mx_provider", "Google")] },
    );
    await runStep(
      "enrich_http",
      { domain: "acme.com" },
      { signals: [sig("http", "tech", "Rails"), sig("http", "tech", "jQuery")], finalUrl: null },
    );

    t = new Date(t.getTime() + 60_000);
    const second = await runStep(
      "enrich_http",
      { domain: "acme.com" },
      { signals: [sig("http", "tech", "Next.js")], finalUrl: null },
    );

    expect(await signalsOf(acme.id)).toMatchObject([
      { step: "dns", type: "mx_provider", value: { provider: "Google" } },
      { step: "http", type: "tech", value: { name: "Next.js" }, jobId: second },
    ]);
    const [row] = await db.select().from(companies).where(eq(companies.id, acme.id));
    expect(row?.lastEnrichedAt).toEqual(t);
  });

  test("re-enrichment keeps signal keys and first-seen while row ids change", async () => {
    const acme = await createCompany("acme.com", "Acme");
    const t0 = "2026-12-01T09:00:00.000Z";
    const t1 = "2026-12-02T09:00:00.000Z";
    const mx = (observedAt: string) => ({ ...sig("dns", "mx_provider", "Google"), observedAt });
    await runStep("enrich_dns", { domain: "acme.com" }, { signals: [mx(t0)] });
    const [before] = await signalsOf(acme.id);

    t = new Date(t1);
    await runStep("enrich_dns", { domain: "acme.com" }, { signals: [mx(t1)] });

    const after = await signalsOf(acme.id);
    expect(after).toEqual([
      expect.objectContaining({
        key: "mx_provider:google",
        firstSeenAt: new Date(t0),
        observedAt: new Date(t1),
      }),
    ]);
    expect(before?.key).toBe("mx_provider:google");
    expect(after[0]?.id).not.toBe(before?.id);
  });

  test("a new key on re-enrichment gets first-seen now", async () => {
    const acme = await createCompany("acme.com", "Acme");
    await runStep(
      "enrich_http",
      { domain: "acme.com" },
      {
        signals: [sig("http", "tech", "Rails")],
        finalUrl: null,
      },
    );
    const later = "2026-12-03T09:00:00.000Z";
    t = new Date(later);
    const nextjs = { ...sig("http", "tech", "Next.js"), observedAt: later };
    await runStep(
      "enrich_http",
      { domain: "acme.com" },
      {
        signals: [{ ...sig("http", "tech", "Rails"), observedAt: later }, nextjs],
        finalUrl: null,
      },
    );

    const rows = await signalsOf(acme.id);
    expect(rows.map((r) => [r.key, r.firstSeenAt?.toISOString()]).sort()).toEqual([
      ["tech:next.js", later],
      ["tech:rails", OBSERVED],
    ]);
  });

  test("first-seen survives a run where the step returns no signals", async () => {
    const acme = await createCompany("acme.com", "Acme");
    const payload = { domain: "acme.com", name: "Acme", careersLinks: [] };
    const post = (observedAt: string): Signal => ({
      step: "jobs",
      type: "job_post",
      url: "https://boards.example/acme/1",
      observedAt,
      strength: "strong",
      value: { board: "greenhouse", title: "Platform Engineer", keywords: ["kubernetes"] },
    });
    await runStep("enrich_jobs", payload, { signals: [post(OBSERVED)] });
    t = new Date("2026-12-02T10:00:00Z");
    await runStep("enrich_jobs", payload, { signals: [] });
    expect(await signalsOf(acme.id)).toEqual([]);
    t = new Date("2026-12-03T10:00:00Z");
    await runStep("enrich_jobs", payload, { signals: [post("2026-12-03T09:00:00.000Z")] });

    expect(await signalsOf(acme.id)).toEqual([
      expect.objectContaining({
        key: "job_post:greenhouse|platform engineer|",
        firstSeenAt: new Date(OBSERVED),
      }),
    ]);
  });

  test("evidence round-trips through the applier", async () => {
    const acme = await createCompany("acme.com", "Acme");
    await runStep(
      "enrich_dns",
      { domain: "acme.com" },
      {
        signals: [{ ...sig("dns", "mx_provider", "Google"), evidence: "MX 10 aspmx.l.google.com" }],
      },
    );

    expect(await signalsOf(acme.id)).toMatchObject([{ evidence: "MX 10 aspmx.l.google.com" }]);
    const detail = await companyDetail(db, acme.id);
    expect(detail?.signals[0]?.signals[0]?.evidence).toBe("MX 10 aspmx.l.google.com");
  });

  test("a step with zero signals is recorded as completed", async () => {
    const acme = await createCompany("acme.com", "Acme");
    await runStep("enrich_dns", { domain: "acme.com" }, { signals: [] });

    expect(await db.transaction((tx) => completedSteps(tx, acme.id))).toEqual({ dns: t });
  });

  test("duplicate signals in one result store once", async () => {
    const acme = await createCompany("acme.com", "Acme");
    await runStep(
      "enrich_http",
      { domain: "acme.com" },
      {
        signals: [sig("http", "tech", "Rails"), sig("http", "tech", " rails ")],
        finalUrl: null,
      },
    );

    expect(await signalsOf(acme.id)).toMatchObject([{ key: "tech:rails" }]);
  });

  test("the same hosting key from dns and http both store", async () => {
    const acme = await createCompany("acme.com", "Acme");
    const hosting = (step: Signal["step"]): Signal => ({
      ...sig(step, "tech", ""),
      type: "hosting",
      evidence: step,
      value: { provider: "Vercel" },
    });
    await runStep("enrich_dns", { domain: "acme.com" }, { signals: [hosting("dns")] });
    await runStep(
      "enrich_http",
      { domain: "acme.com" },
      {
        signals: [hosting("http")],
        finalUrl: null,
      },
    );
    t = new Date(t.getTime() + 60_000);
    await runStep("enrich_dns", { domain: "acme.com" }, { signals: [hosting("dns")] });

    expect(await signalsOf(acme.id)).toMatchObject([
      { step: "dns", key: "hosting:vercel" },
      { step: "http", key: "hosting:vercel" },
    ]);
  });

  test("steps that end the chain store their signals and queue nothing", async () => {
    const acme = await createCompany("acme.com", "Acme");
    const ids = {
      dns: await runStep(
        "enrich_dns",
        { domain: "acme.com" },
        { signals: [sig("dns", "tech", "dns")] },
      ),
      subdomains: await runStep(
        "enrich_subdomains",
        { domain: "acme.com" },
        { signals: [sig("subdomains", "tech", "subdomains")] },
      ),
      jobs: await runStep(
        "enrich_jobs",
        { domain: "acme.com", name: "Acme", careersLinks: [] },
        { signals: [sig("jobs", "tech", "jobs")] },
      ),
      github: await runStep(
        "enrich_github",
        { domain: "acme.com", name: "Acme", githubLinks: [] },
        { signals: [sig("github", "tech", "github")] },
      ),
    };

    expect(await signalsOf(acme.id)).toMatchObject([
      { step: "dns", value: { name: "dns" }, jobId: ids.dns },
      { step: "github", value: { name: "github" }, jobId: ids.github },
      { step: "jobs", value: { name: "jobs" }, jobId: ids.jobs },
      { step: "subdomains", value: { name: "subdomains" }, jobId: ids.subdomains },
    ]);
    const [row] = await db.select().from(companies).where(eq(companies.id, acme.id));
    expect(row?.lastEnrichedAt).toEqual(t);
    expect(await queued()).toEqual([]);
  });

  test("NUL bytes are stripped from page text and signals", async () => {
    const acme = await createCompany("acme.com", "Acme");
    const signal = { ...sig("pages", "page", "Sec\u0000urity"), url: "https://acme.com/\u0000s" };
    await runStep(
      "enrich_pages",
      { domain: "acme.com", baseUrl: "https://acme.com" },
      {
        signals: [signal],
        pages: [{ url: "https://acme.com/\u0000", kind: "home", text: "Wel\u0000come" }],
        links: { careers: [], github: [] },
      },
    );

    expect(await db.select().from(companyPages)).toMatchObject([
      { url: "https://acme.com/", text: "Welcome" },
    ]);
    expect(await signalsOf(acme.id)).toMatchObject([
      { url: "https://acme.com/s", value: { kind: "security", title: "Security" } },
    ]);
  });

  test("result for a deleted company is ignored", async () => {
    const acme = await createCompany("acme.com", "Acme");
    await db.delete(companies).where(eq(companies.id, acme.id));

    await runStep(
      "enrich_pages",
      { domain: "acme.com", baseUrl: "https://acme.com" },
      {
        signals: [sig("pages", "page", "Security")],
        pages: [{ url: "https://acme.com/", kind: "home", text: "Welcome" }],
        links: { careers: [], github: [] },
      },
    );

    expect(await db.select().from(signals)).toEqual([]);
    expect(await db.select().from(companyPages)).toEqual([]);
    expect(await queued()).toEqual([]);
    const done = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "enrich_pages"), inArray(jobs.status, ["done"])));
    expect(done).toHaveLength(1);
  });
});

describe("enrichment locks", () => {
  test("dns and http completing together with shared keys in opposite order do not deadlock", async () => {
    const loman = await createCompany("loman.example", "Loman");
    const hosting = (step: Signal["step"], provider: string): Signal => ({
      ...sig(step, "tech", ""),
      type: "hosting",
      value: { provider },
    });
    const dns = await enqueue(db, "enrich_dns", { domain: "loman.example" }, { now: t });
    const http = await enqueue(db, "enrich_http", { domain: "loman.example" }, { now: t });
    const caps = [...JOBS.enrich_dns.requires, ...JOBS.enrich_http.requires];
    const claimed = await claimFor(db, workerId, caps, 10, 60, { now: t });
    const dnsJob = claimed.find((j) => j.id === dns.id);
    const httpJob = claimed.find((j) => j.id === http.id);
    if (!dnsJob || !httpJob) throw new Error("enrich jobs not claimed");
    const gate = await heldTransaction(db, (tx) =>
      tx
        .insert(signalFirstSeen)
        .values({ companyId: loman.id, key: "mx_provider:google", firstSeenAt: t }),
    );

    try {
      const dnsCompleting = complete(
        db,
        dnsJob.id,
        dnsJob.leaseToken,
        {
          signals: [
            hosting("dns", "Vercel"),
            sig("dns", "mx_provider", "Google"),
            hosting("dns", "Fly"),
          ],
        },
        applierOf("enrich_dns"),
        { now: t },
      );
      await lockWaits(db, 1, dnsCompleting);
      const httpCompleting = complete(
        db,
        httpJob.id,
        httpJob.leaseToken,
        { signals: [hosting("http", "Fly"), hosting("http", "Vercel")], finalUrl: null },
        applierOf("enrich_http"),
        { now: t },
      );
      await lockWaits(db, 2, httpCompleting);
      gate.release();

      expect(await dnsCompleting).toBe("ok");
      expect(await httpCompleting).toBe("ok");
      await gate.done;
      expect((await signalsOf(loman.id)).map((s) => `${s.step} ${s.key}`).sort()).toEqual([
        "dns hosting:fly",
        "dns hosting:vercel",
        "dns mx_provider:google",
        "http hosting:fly",
        "http hosting:vercel",
      ]);
    } finally {
      gate.release();
    }
  });
});
