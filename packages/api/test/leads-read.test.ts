import { beforeEach, describe, expect, test } from "bun:test";
import { type LeadStatus, type Rule, type Service, type Signal, signalKey } from "@willy/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  type CitationSnapshot,
  companies,
  companySources,
  fits,
  jobs,
  leads,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
  sources,
} from "../src/db/schema";
import { transitionLead } from "../src/leads/lifecycle";
import { getLead, leadContext, listLeads } from "../src/leads/read";
import { refreshLead } from "../src/leads/refresh";
import { evaluateCompany } from "../src/rules/evaluate";
import { resetDb, testDb } from "./helpers";

let db: Db;
const now = new Date("2026-12-01T10:00:00Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};
const JOB_POST: Rule = {
  id: "job-post",
  label: "Hiring",
  kind: "signal",
  filter: 's.type == "job_post"',
  test: { op: "exists" },
  effect: { points: 10 },
};

function sig(over: Partial<Signal> & Pick<Signal, "type" | "value" | "step">): Signal {
  return {
    url: "https://loman.example",
    strength: "medium",
    observedAt: now.toISOString(),
    ...over,
  } as Signal;
}
const MX = sig({
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  evidence: "MX 1 aspmx.l.google.example",
});
const JOB = sig({
  step: "jobs",
  type: "job_post",
  value: { board: "lever", title: "Salesman", keywords: [] },
});
const MX_KEY = signalKey(MX);

async function createService(
  slug: string,
  rules: Rule[] = [MX_GOOGLE],
  over: Partial<Service> = {},
) {
  const [row] = await db
    .insert(services)
    .values({
      slug,
      name: `Service ${slug}`,
      pitch: "pitch",
      priorityWeight: 1,
      active: true,
      rules,
      llmThreshold: 25,
      ...over,
    })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

interface Stored {
  signal: Signal;
  firstSeenAt?: Date;
}

/** A company with stored signals (first seen as given, else at their observation) evaluated against the active services. */
async function company(domain: string, list: Stored[] = [{ signal: MX }]) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  const rows = list.map(({ signal: s }) => ({
    companyId: row.id,
    step: s.step,
    type: s.type,
    value: s.value,
    url: s.url,
    strength: s.strength,
    evidence: s.evidence ?? null,
    observedAt: new Date(s.observedAt),
    key: signalKey(s),
  }));
  if (rows.length > 0) {
    await db.insert(signals).values(rows);
    await db.insert(signalFirstSeen).values(
      list.map(({ signal: s, firstSeenAt }, i) => ({
        companyId: row.id,
        key: rows[i]?.key as string,
        firstSeenAt: firstSeenAt ?? new Date(s.observedAt),
      })),
    );
  }
  await db.transaction((tx) => evaluateCompany(tx, row.id, now));
  return row;
}

function snapshot(s: Signal): CitationSnapshot {
  return {
    source: "signal",
    key: signalKey(s),
    type: s.type,
    step: s.step,
    strength: s.strength,
    value: s.value,
    url: s.url,
    ...(s.evidence ? { evidence: s.evidence } : {}),
    observedAt: s.observedAt,
    firstSeenAt: s.observedAt,
  } as CitationSnapshot;
}

async function insertFit(
  companyId: string,
  serviceId: string,
  over: Partial<typeof fits.$inferInsert> = {},
) {
  const [row] = await db
    .insert(fits)
    .values({
      companyId,
      serviceId,
      score: 80,
      rationale: [{ text: "Runs on Google mail", citationKeys: [MX_KEY] }],
      disqualifiers: [],
      citations: [snapshot(MX)],
      ruleScore: 30,
      model: "qwen3:32b",
      promptVersion: "qualify-v1",
      createdAt: now,
      ...over,
    })
    .returning();
  if (!row) throw new Error("fit not created");
  await db.transaction((tx) => refreshLead(tx, companyId, now));
  return row;
}

async function freshnessOf(companyId: string) {
  const lead = await getLead(db, companyId, now);
  return lead?.breakdown.find((f) => f.name === "freshness");
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("getLead", () => {
  test("is null for an unknown company", async () => {
    expect(await getLead(db, crypto.randomUUID(), now)).toBeNull();
  });

  test("a new job post first seen yesterday makes an old lead fresh", async () => {
    const svc = await createService("web", [MX_GOOGLE, JOB_POST]);
    const c = await company("loman.example", [
      { signal: MX, firstSeenAt: daysAgo(200) },
      { signal: { ...JOB, observedAt: daysAgo(1).toISOString() }, firstSeenAt: daysAgo(1) },
    ]);
    await insertFit(c.id, svc);
    const f = await freshnessOf(c.id);
    expect(f?.value).toBe(1);
    expect(f?.reason).toBe("job post 'Salesman' first seen 1 day ago");
  });

  test("a flagged signal no longer keeps the lead fresh", async () => {
    const svc = await createService("web", [MX_GOOGLE, JOB_POST]);
    const c = await company("loman.example", [
      { signal: MX, firstSeenAt: daysAgo(200) },
      { signal: { ...JOB, observedAt: daysAgo(1).toISOString() }, firstSeenAt: daysAgo(1) },
    ]);
    await insertFit(c.id, svc, {
      rationale: [{ text: "Hiring", citationKeys: [MX_KEY, signalKey(JOB)] }],
      citations: [snapshot(MX), snapshot(JOB)],
    });
    expect((await freshnessOf(c.id))?.value).toBe(1);
    await db
      .insert(signalFlags)
      .values({ companyId: c.id, signalKey: signalKey(JOB), signalType: "job_post" });
    expect((await freshnessOf(c.id))?.value).toBe(0.5);
  });

  test("re-enrichment alone does not refresh a lead", async () => {
    const svc = await createService("web");
    const c = await company("loman.example", [{ signal: MX, firstSeenAt: daysAgo(200) }]);
    await insertFit(c.id, svc);
    expect((await freshnessOf(c.id))?.value).toBe(0.5);
  });

  test("flagging one of three citations scales the fit and says so", async () => {
    const svc = await createService("web");
    const extra = [
      sig({ step: "http", type: "tech", value: { name: "Rails" } }),
      sig({ step: "http", type: "tech", value: { name: "React" } }),
    ];
    const c = await company("loman.example", [
      { signal: MX },
      ...extra.map((signal) => ({ signal })),
    ]);
    const keys = [MX, ...extra].map(signalKey);
    await insertFit(c.id, svc, {
      score: 72,
      rationale: [{ text: "Stack fits", citationKeys: keys }],
      citations: [MX, ...extra].map(snapshot),
    });
    await db
      .insert(signalFlags)
      .values({ companyId: c.id, signalKey: keys[1] as string, signalType: "tech" });
    const lead = await getLead(db, c.id, now);
    expect(lead?.breakdown[0]?.reason).toBe("72 × 2 of 3 citations hold");
    expect(lead?.fits[0]).toMatchObject({ citationsHeld: 2, citationsTotal: 3, adjustedScore: 48 });
  });

  test("a cited signal gone after re-enrichment renders from its snapshot", async () => {
    const svc = await createService("web", [MX_GOOGLE, JOB_POST]);
    const c = await company("loman.example", [
      { signal: MX, firstSeenAt: daysAgo(5) },
      { signal: JOB, firstSeenAt: daysAgo(100) },
    ]);
    await insertFit(c.id, svc);
    await db.delete(signals).where(and(eq(signals.companyId, c.id), eq(signals.step, "dns")));
    const lead = await getLead(db, c.id, now);
    const citation = lead?.fits[0]?.rationale[0]?.citations[0];
    expect(citation).toMatchObject({ source: "signal", key: MX_KEY, seen: "no_longer_seen" });
    expect(lead?.fits[0]?.citationsHeld).toBe(1);
    expect((await freshnessOf(c.id))?.value).toBe(1);
  });

  test("a current cited signal renders as seen with its flag", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, svc);
    const lead = await getLead(db, c.id, now);
    expect(lead?.fits[0]?.rationale[0]?.citations[0]).toMatchObject({
      source: "signal",
      seen: "current",
      flagged: false,
      signal: { type: "mx_provider" },
    });
  });

  test("an uncited sentence is marked and page citations come from the snapshot", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    const pageKey = "page:https://loman.example/about";
    await insertFit(c.id, svc, {
      rationale: [
        { text: "Sells things", citationKeys: [MX_KEY, pageKey] },
        { text: "Seems busy", citationKeys: [] },
      ],
      citations: [
        snapshot(MX),
        {
          source: "page",
          key: pageKey as `page:${string}`,
          url: "https://loman.example/about",
          kind: "about",
          excerpt: "We sell",
          fetchedAt: now.toISOString(),
        },
      ],
    });
    const rationale = (await getLead(db, c.id, now))?.fits[0]?.rationale;
    expect(rationale?.[0]?.uncited).toBe(false);
    expect(rationale?.[0]?.citations.map((x) => x.source)).toEqual(["signal", "page"]);
    expect(rationale?.[1]?.uncited).toBe(true);
  });

  test("a cited disqualifier counts and an uncited one is shown but does not", async () => {
    const a = await createService("alpha");
    const b = await createService("beta");
    const c = await company("loman.example");
    await insertFit(c.id, a, {
      disqualifiers: [{ text: "In-house team", citationKeys: [MX_KEY] }],
    });
    await insertFit(c.id, b, {
      score: 60,
      disqualifiers: [{ text: "Maybe large", citationKeys: [] }],
    });
    const lead = await getLead(db, c.id, now);
    const byService = Object.fromEntries((lead?.fits ?? []).map((f) => [f.serviceSlug, f]));
    expect(byService.alpha?.ranks).toBe(false);
    expect(byService.alpha?.disqualifiers[0]?.counts).toBe(true);
    expect(byService.beta?.ranks).toBe(true);
    expect(byService.beta?.disqualifiers[0]?.counts).toBe(false);
    expect(lead?.breakdown.find((f) => f.name === "priority")?.reason).toBe("service beta");
  });

  test("a fit whose rules no longer pass does not rank and shows rulesPass false", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, svc);
    await db.delete(signals).where(eq(signals.companyId, c.id));
    await db.transaction((tx) => evaluateCompany(tx, c.id, now));
    const lead = await getLead(db, c.id, now);
    expect(lead?.fits[0]).toMatchObject({ rulesPass: false, ranks: false });
    expect(lead?.score).toBeNull();
    expect(lead?.status).toBe("new");
    expect(lead?.statusReason).toBe("no_service_passes");
  });

  test("superseded fits do not rank and count as history", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, svc, { score: 95, supersededAt: daysAgo(2) });
    await insertFit(c.id, svc, { score: 60 });
    const lead = await getLead(db, c.id, now);
    expect(lead?.fits).toHaveLength(1);
    expect(lead?.fits[0]).toMatchObject({ score: 60, history: 1 });
    expect(lead?.breakdown[0]?.value).toBe(60);
  });

  test("lists rule matches with their signals, flag counts and queued fit jobs", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await db
      .insert(signalFlags)
      .values({ companyId: c.id, signalKey: "tech:old", signalType: "tech" });
    await db.insert(jobs).values({
      type: "qualify_fit",
      payload: { companyId: c.id, serviceId: svc },
      status: "queued",
      maxAttempts: 3,
    });
    const lead = await getLead(db, c.id, now);
    expect(lead?.company.domain).toBe("loman.example");
    expect(lead?.flagCounts).toEqual({ tech: 1 });
    expect(lead?.activeFitJobs).toEqual(["web"]);
    expect(lead?.evaluations[0]).toMatchObject({ serviceSlug: "web", passed: true, threshold: 25 });
    expect(lead?.evaluations[0]?.matches[0]?.signals[0]).toMatchObject({
      key: MX_KEY,
      flagged: false,
    });
  });
});

describe("listLeads", () => {
  async function seed() {
    const svc = await createService("web");
    const good = await company("good.example");
    await insertFit(good.id, svc, { score: 60 });
    const low = await company("low.example");
    await insertFit(low.id, svc, { score: 40 });
    const none = await company("none.example", []);
    const waiting = await company("waiting.example");
    const dnc = await company("dnc.example");
    await insertFit(dnc.id, svc, { score: 90 });
    await db
      .update(leads)
      .set({ status: "do_not_contact", userActedAt: now })
      .where(eq(leads.companyId, dnc.id));
    const dq = await company("dq.example");
    await insertFit(dq.id, svc, {
      disqualifiers: [{ text: "In-house", citationKeys: [MX_KEY] }],
    });
    return { good, low, none, waiting, dnc, dq };
  }

  test("lists ready and new leads, hides do not contact, counts new leads by verdict and filters to one verdict", async () => {
    await seed();
    const queue = await listLeads(db, {}, now);
    expect(queue.items.map((i) => i.domain).sort()).toEqual([
      "dq.example",
      "good.example",
      "low.example",
      "none.example",
      "waiting.example",
    ]);
    expect(queue.items.find((i) => i.domain === "good.example")).toMatchObject({
      status: "ready",
      score: 60,
      topService: { slug: "web", name: "Service web" },
      rationale: { text: "Runs on Google mail", uncited: false },
    });
    expect(queue.counts).toEqual({ below_cutoff: 1, llm_disqualified: 1, no_service_passes: 1 });

    const below = await listLeads(db, { reason: "below_cutoff" }, now);
    expect(below.items.map((i) => i.domain)).toEqual(["low.example"]);
    expect(below.counts).toEqual(queue.counts);
  });

  test("the row's rationale is the first cited sentence, else the first one marked uncited", async () => {
    const svc = await createService("web");
    const cited = await company("cited.example");
    await insertFit(cited.id, svc, {
      rationale: [
        { text: "A small team", citationKeys: [] },
        { text: "Runs on Google mail", citationKeys: [MX_KEY] },
      ],
    });
    const bare = await company("bare.example");
    await insertFit(bare.id, svc, {
      rationale: [
        { text: "Seems busy", citationKeys: [] },
        { text: "Sells things", citationKeys: [] },
      ],
    });
    const rows = (await listLeads(db, {}, now)).items;
    expect(rows.find((r) => r.domain === "cited.example")?.rationale).toEqual({
      text: "Runs on Google mail",
      uncited: false,
    });
    expect(rows.find((r) => r.domain === "bare.example")?.rationale).toEqual({
      text: "Seems busy",
      uncited: true,
    });
  });

  test("filters by status and region and pages with a cursor", async () => {
    const { good, dnc } = await seed();
    const [src] = await db
      .insert(sources)
      .values({ kind: "yc", name: "YC directory", config: {}, filters: {}, weight: 0.5 } as never)
      .returning();
    if (!src) throw new Error("no source");
    await db.insert(companySources).values({
      companyId: good.id,
      sourceId: src.id,
      facts: { country: "Germany" },
      sourceUrl: "https://yc.example/good",
    });
    const europe = await listLeads(db, { region: "europe" }, now);
    expect(europe.items.map((i) => i.domain)).toEqual(["good.example"]);
    expect(europe.items[0]?.score).toBe(30);
    expect(europe.items[0]?.breakdown.find((f) => f.name === "source")?.reason).toBe(
      "YC directory 0.5",
    );
    const banned = await listLeads(db, { status: ["do_not_contact"] }, now);
    expect(banned.items.map((i) => i.companyId)).toEqual([dnc.id]);

    const status: LeadStatus[] = ["ready", "do_not_contact"];
    const first = await listLeads(db, { status, limit: 1 }, now);
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await listLeads(db, { status, limit: 1, cursor: first.nextCursor ?? "" }, now);
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.companyId).not.toBe(first.items[0]?.companyId);
    expect(second.nextCursor).toBeNull();
  });

  test("equal scores order by rule score, then newest fit", async () => {
    const svc = await createService("web", [MX_GOOGLE, JOB_POST]);
    const newer = await company("newer.example");
    const older = await company("older.example");
    const richer = await company("richer.example", [{ signal: MX }, { signal: JOB }]);
    await insertFit(newer.id, svc, { createdAt: daysAgo(1) });
    await insertFit(older.id, svc, { createdAt: daysAgo(2) });
    await insertFit(richer.id, svc, { createdAt: daysAgo(3) });
    const queue = await listLeads(db, {}, now);
    expect(queue.items.map((i) => i.domain)).toEqual([
      "richer.example",
      "newer.example",
      "older.example",
    ]);
  });

  test("under a service filter score, top service and willy's status come from that service alone", async () => {
    const a = await createService("alpha");
    const b = await createService("beta", [JOB_POST], { llmThreshold: 5 });
    const both = await company("both.example", [{ signal: MX }, { signal: JOB }]);
    await insertFit(both.id, a, { score: 90 });
    await insertFit(both.id, b, { score: 40 });
    const onlyA = await company("onlya.example");
    await insertFit(onlyA.id, a, { score: 70 });

    const underB = await listLeads(db, { service: "beta", status: ["ready", "new"] }, now);
    expect(underB.items.map((i) => i.domain)).toEqual(["both.example", "onlya.example"]);
    expect(underB.items[1]).toMatchObject({
      status: "new",
      statusReason: "no_service_passes",
      score: null,
    });
    expect(underB.items[0]).toMatchObject({
      status: "new",
      statusReason: "below_cutoff",
      score: 40,
      topService: { slug: "beta" },
    });
    const overall = await listLeads(db, {}, now);
    expect(overall.items.find((i) => i.domain === "both.example")).toMatchObject({
      status: "ready",
      score: 90,
      topService: { slug: "alpha" },
    });
    const filtered = await listLeads(db, { service: "beta", status: ["ready"] }, now);
    expect(filtered.items).toEqual([]);
    expect(filtered.counts).toEqual(overall.counts);

    await transitionLead(db, onlyA.id, { to: "contacted", services: ["alpha"] }, now);
    const moved = await listLeads(db, { service: "beta", status: ["contacted"] }, now);
    expect(moved.items.map((i) => [i.domain, i.status])).toEqual([["onlya.example", "contacted"]]);
  });

  test("unscored leads sort after scored ones", async () => {
    const svc = await createService("web");
    const waiting = await company("waiting.example");
    const scored = await company("scored.example");
    await insertFit(scored.id, svc, { score: 10 });
    const queue = await listLeads(db, { status: ["new"] }, now);
    expect(queue.items.map((i) => i.companyId)).toEqual([scored.id, waiting.id]);
  });
});

describe("leadContext", () => {
  test("snapshots status, score, breakdown and fits", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    const f = await insertFit(c.id, svc, { score: 70 });
    const ctx = await leadContext(db, c.id, now);
    expect(ctx).toMatchObject({
      status: "ready",
      statusReason: null,
      score: 70,
      topService: "web",
      fits: [
        {
          serviceSlug: "web",
          fitId: f.id,
          score: 70,
          adjustedScore: 70,
          ruleScore: 30,
          model: "qwen3:32b",
          promptVersion: "qualify-v1",
        },
      ],
    });
    expect(ctx.breakdown).toHaveLength(6);
  });
});
