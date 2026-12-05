import { beforeEach, describe, expect, test } from "bun:test";
import { type FitSnapshotV2, type Rule, type Service, type Signal, signalKey } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  type CitationSnapshot,
  companies,
  companyResearch,
  type fits,
  jobs,
  leadEntries,
  leads,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
} from "../src/db/schema";
import { noIssues } from "../src/issues/record";
import { setFlag } from "../src/leads/actions";
import { leadCards } from "../src/leads/lists";
import { getLead, leadContext } from "../src/leads/read";
import { refreshLead } from "../src/leads/refresh";
import { reevaluateRound } from "../src/reevaluation/loop";
import { requestReevaluation } from "../src/reevaluation/mark";
import { evaluateCompany, evaluationInputs } from "../src/rules/evaluate";
import { putLlmSettings } from "../src/settings/repo";
import {
  ACTIVATED_AT,
  drainReevaluations,
  insertFit as fixtureFit,
  resetDb,
  seedUser,
  testDb,
} from "./helpers";
import { axis, near, tagCompany } from "./industry-fixtures";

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

const SMALL_TEAM: Rule = {
  id: "small-team",
  label: "Small team",
  kind: "signal",
  filter: 's.type == "team_size"',
  test: { op: "exists" },
  effect: { points: 30 },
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
      activatedAt: ACTIVATED_AT,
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
  over: Partial<Omit<typeof fits.$inferInsert, "snapshot">> = {},
  snap: Partial<FitSnapshotV2> = {},
) {
  const row = await fixtureFit(
    db,
    {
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
    },
    snap,
  );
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

describe("getLead industries", () => {
  test("the lead read gives each tag its top keyword and origin", async () => {
    const [row] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    const id = row?.id as string;
    await tagCompany(db, id, { label: "Logistics", vector: axis(0) }, 0.9, [
      { text: "freight", origin: "site_meta", weight: 0.7, vector: near(0.9) },
      { text: "trucking", origin: "facts_model", weight: 1, vector: near(0.8) },
      { text: "gardening", origin: "tender", weight: 0.8, vector: axis(5) },
    ]);
    await tagCompany(db, id, { label: "Banking", vector: axis(1) }, 0.5, [
      { text: "loans", origin: "wikidata", weight: 1, vector: axis(1) },
    ]);
    const lead = await getLead(db, id, now);
    expect(lead?.industries).toEqual([
      {
        key: "logistics",
        label: "Logistics",
        score: expect.closeTo(0.9, 4),
        keyword: "trucking",
        origin: "facts_model",
      },
      {
        key: "banking",
        label: "Banking",
        score: expect.closeTo(0.5, 4),
        keyword: "loans",
        origin: "wikidata",
      },
    ]);
  });

  test("a tag whose company has no keyword rows has a null keyword and origin", async () => {
    const [row] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    const id = row?.id as string;
    await tagCompany(db, id, { label: "Logistics" }, 0.9);
    const lead = await getLead(db, id, now);
    expect(lead?.industries).toEqual([
      {
        key: "logistics",
        label: "Logistics",
        score: expect.closeTo(0.9, 4),
        keyword: null,
        origin: null,
      },
    ]);
  });

  test("a lead without tags has none", async () => {
    const [row] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    const id = row?.id as string;
    expect((await getLead(db, id, now))?.industries).toEqual([]);
  });
});

describe("getLead", () => {
  test("a lead contacted 30 days ago with an entry yesterday is not probably cold; without it, it is", async () => {
    const user = await seedUser(db);
    const warm = await company("warm.example");
    const cold = await company("cold.example");
    for (const c of [warm, cold]) {
      await db
        .update(leads)
        .set({ status: "contacted", statusAt: daysAgo(30), userActedAt: daysAgo(30) })
        .where(eq(leads.companyId, c.id));
    }
    await db
      .insert(leadEntries)
      .values({ companyId: warm.id, userId: user.id, text: "Called back.", createdAt: daysAgo(1) });
    await db
      .update(leads)
      .set({ lastEntryAt: daysAgo(1) })
      .where(eq(leads.companyId, warm.id));
    expect((await getLead(db, warm.id, now))?.probablyCold).toBe(false);
    expect((await getLead(db, cold.id, now))?.probablyCold).toBe(true);
  });

  test("the top service is the one the board ranks first, with its fit score", async () => {
    const plain = await createService("plain");
    const heavy = await createService("heavy", [MX_GOOGLE], { priorityWeight: 2 });
    const c = await company("loman.example");
    await insertFit(c.id, plain, { score: 80 });
    await insertFit(c.id, heavy, { score: 60 });
    expect((await getLead(db, c.id, now))?.topService).toEqual({
      slug: "heavy",
      name: "Service heavy",
      fitScore: 60,
    });
  });

  test("a lead without a ranked fit has no top service", async () => {
    await createService("web");
    const c = await company("loman.example");
    expect((await getLead(db, c.id, now))?.topService).toBeNull();
  });

  test("carries the qualify cutoff the fits are judged against", async () => {
    const c = await company("loman.example");
    expect((await getLead(db, c.id, now))?.qualifyCutoff).toBe(50);
  });

  test("a lead a user moved to ready reads as willy moved it after a fit below the cutoff; a cold one stays cold", async () => {
    const web = await createService("web");
    const ready = await company("ready.example");
    const cold = await company("cold.example");
    await db
      .update(leads)
      .set({ status: "ready", userActedAt: daysAgo(1) })
      .where(eq(leads.companyId, ready.id));
    await db
      .update(leads)
      .set({ status: "cold", userActedAt: daysAgo(1) })
      .where(eq(leads.companyId, cold.id));
    await insertFit(ready.id, web, { score: 10 });
    await insertFit(cold.id, web, { score: 95 });

    expect(await getLead(db, ready.id, now)).toMatchObject({
      status: "new",
      statusReason: "below_cutoff",
    });
    expect(await getLead(db, cold.id, now)).toMatchObject({ status: "cold", statusReason: null });
  });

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
    await setFlag(db, c.id, signalKey(JOB), true, now);
    expect((await freshnessOf(c.id))?.value).toBe(0.5);
  });

  test("fact and leader signals are left out of the newest evidence", async () => {
    const svc = await createService("web", [MX_GOOGLE, JOB_POST]);
    const team = sig({
      step: "facts",
      type: "team_size",
      value: { count: 12, provider: "wikidata", sources: ["https://wikidata.example/loman"] },
    });
    const leader = sig({
      step: "facts",
      type: "leader",
      value: {
        name: "Willy Loman",
        role: "ceo",
        provider: "wikidata",
        sources: ["https://wikidata.example/loman"],
      },
    });
    const c = await company("loman.example", [
      { signal: MX, firstSeenAt: daysAgo(200) },
      { signal: JOB, firstSeenAt: daysAgo(40) },
      { signal: team, firstSeenAt: now },
      { signal: leader, firstSeenAt: now },
    ]);
    await insertFit(c.id, svc, {
      rationale: [
        { text: "Hiring", citationKeys: [signalKey(JOB), signalKey(team), signalKey(leader)] },
      ],
      citations: [snapshot(JOB), snapshot(team), snapshot(leader)],
    });
    const f = await freshnessOf(c.id);
    expect(f?.reason).toBe("job post 'Salesman' first seen 40 days ago");
  });

  test("a post counts from its publication date, so an old post is not fresh evidence", async () => {
    const svc = await createService("web");
    const post = (title: string, days: number) =>
      sig({
        step: "posts",
        type: "post",
        url: `https://loman.example/blog/${days}`,
        observedAt: daysAgo(days).toISOString(),
        value: {
          platform: "blog",
          title,
          role: "company",
          publishedAt: daysAgo(days).toISOString(),
        },
      });
    const old = post("On the road", 300);
    const c = await company("loman.example", [
      { signal: MX, firstSeenAt: daysAgo(200) },
      { signal: old, firstSeenAt: now },
    ]);
    await insertFit(c.id, svc, {
      rationale: [{ text: "Blogs", citationKeys: [MX_KEY, signalKey(old)] }],
      citations: [snapshot(MX), snapshot(old)],
    });
    expect(await freshnessOf(c.id)).toMatchObject({
      value: 0.5,
      reason: "mx provider Google first seen 200 days ago",
    });

    const recent = post("Back in Boston", 10);
    const d = await company("biff.example", [
      { signal: MX, firstSeenAt: daysAgo(200) },
      { signal: recent, firstSeenAt: now },
    ]);
    await insertFit(d.id, svc, {
      rationale: [{ text: "Blogs", citationKeys: [MX_KEY, signalKey(recent)] }],
      citations: [snapshot(MX), snapshot(recent)],
    });
    expect((await freshnessOf(d.id))?.reason).toBe("post 'Back in Boston' first seen 10 days ago");
  });

  test("a fit citing only facts has no dated evidence", async () => {
    const svc = await createService("web", [SMALL_TEAM]);
    const team = sig({
      step: "facts",
      type: "team_size",
      value: { count: 12, provider: "wikidata", sources: ["https://wikidata.example/loman"] },
    });
    const c = await company("loman.example", [{ signal: team, firstSeenAt: now }]);
    await insertFit(c.id, svc, {
      rationale: [{ text: "Small team", citationKeys: [signalKey(team)] }],
      citations: [snapshot(team)],
    });
    const f = await freshnessOf(c.id);
    expect(f?.value).toBe(0.5);
    expect(f?.reason).toBe("no dated evidence");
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
    await insertFit(
      c.id,
      svc,
      {
        score: 72,
        rationale: [{ text: "Stack fits", citationKeys: keys }],
        citations: [MX, ...extra].map(snapshot),
      },
      { flagged: [keys[1] as string] },
    );
    const lead = await getLead(db, c.id, now);
    expect(lead?.breakdown[0]?.reason).toBe("72 × 2 of 3 citations hold");
    expect(lead?.fits[0]?.latest).toMatchObject({
      citationsHeld: 2,
      citationsTotal: 3,
      adjustedScore: 48,
    });
  });

  test("the lead's fit view lists each target with its level", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, svc, {
      ratings: [
        { target: "Uses Google mail", evidence: "strong", citationKeys: [MX_KEY] },
        { target: "Hiring salesmen", evidence: "none", citationKeys: [] },
      ],
    });
    const fit = (await getLead(db, c.id, now))?.fits[0]?.latest;
    expect(fit?.ratings?.map(({ target, evidence }) => ({ target, evidence }))).toEqual([
      { target: "Uses Google mail", evidence: "strong" },
      { target: "Hiring salesmen", evidence: "none" },
    ]);
  });

  test("a fit without ratings has a null ratings view", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, svc);
    expect((await getLead(db, c.id, now))?.fits[0]?.latest.ratings).toBeNull();
  });

  test("a signal cited only by a rating counts as evidence for freshness", async () => {
    const svc = await createService("web");
    const c = await company("loman.example", [
      { signal: MX, firstSeenAt: daysAgo(200) },
      { signal: { ...JOB, observedAt: daysAgo(3).toISOString() }, firstSeenAt: daysAgo(3) },
    ]);
    await insertFit(c.id, svc, {
      ratings: [{ target: "Hiring", evidence: "partial", citationKeys: [signalKey(JOB)] }],
      citations: [snapshot(MX), snapshot(JOB)],
    });
    const f = await freshnessOf(c.id);
    expect(f?.value).toBe(1);
    expect(f?.reason).toBe("job post 'Salesman' first seen 3 days ago");
  });

  test("the lead's fit view counts pages in its citations", async () => {
    const svc = await createService("web");
    const extra = sig({ step: "http", type: "tech", value: { name: "Rails" } });
    const c = await company("loman.example", [{ signal: MX }, { signal: extra }]);
    const pageKey = "page:https://loman.example/about";
    await insertFit(
      c.id,
      svc,
      {
        score: 60,
        rationale: [{ text: "Stack fits", citationKeys: [MX_KEY, signalKey(extra), pageKey] }],
        citations: [MX, extra].map(snapshot),
      },
      { flagged: [MX_KEY] },
    );
    const lead = await getLead(db, c.id, now);
    expect(lead?.breakdown[0]?.reason).toBe("60 × 2 of 3 citations hold");
    expect(lead?.fits[0]?.latest).toMatchObject({
      citationsHeld: 2,
      citationsTotal: 3,
      adjustedScore: 40,
    });
  });

  test("a disqualifier citing only a page does not disqualify (deferred)", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, svc, {
      disqualifiers: [{ text: "In-house team", citationKeys: ["page:https://loman.example/team"] }],
    });
    const fit = (await getLead(db, c.id, now))?.fits[0];
    expect(fit?.latest.disqualifiers[0]?.counts).toBe(false);
    expect(fit?.ranks).toBe(true);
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
    const citation = lead?.fits[0]?.latest.rationale[0]?.citations[0];
    expect(citation).toMatchObject({ source: "signal", key: MX_KEY });
    expect(lead?.fits[0]?.latest.citationsHeld).toBe(1);
    expect((await freshnessOf(c.id))?.value).toBe(1);
  });

  test("a cited signal renders with its flag", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, svc);
    const lead = await getLead(db, c.id, now);
    expect(lead?.fits[0]?.latest.rationale[0]?.citations[0]).toMatchObject({
      source: "signal",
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
    const rationale = (await getLead(db, c.id, now))?.fits[0]?.latest.rationale;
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
    expect(byService.alpha?.latest.disqualifiers[0]?.counts).toBe(true);
    expect(byService.beta?.ranks).toBe(true);
    expect(byService.beta?.latest.disqualifiers[0]?.counts).toBe(false);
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

  test("superseded fits do not rank and count in the total", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, svc, { score: 95, supersededAt: daysAgo(2) });
    await insertFit(c.id, svc, { score: 60 });
    const lead = await getLead(db, c.id, now);
    expect(lead?.fits).toHaveLength(1);
    expect(lead?.fits[0]).toMatchObject({ total: 2, latest: { score: 60 } });
    expect(lead?.breakdown[0]?.value).toBe(60);
  });

  test("a rule match's signal carries the time it was first seen", async () => {
    await createService("web");
    const c = await company("loman.example", [{ signal: MX, firstSeenAt: daysAgo(40) }]);
    const lead = await getLead(db, c.id, now);
    expect(lead?.evaluations[0]?.matches[0]?.signals[0]?.firstSeenAt).toBe(
      daysAgo(40).toISOString(),
    );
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

describe("getLead rule misses", () => {
  test("lists missed rules with the near-miss signals and what is still unchecked", async () => {
    const two: Rule = {
      id: "two-mail",
      label: "Two mail signals",
      kind: "signal",
      filter: 's.type == "mx_provider"',
      test: { op: "atLeast", n: 2 },
      effect: { points: 20 },
    };
    const noJobs: Rule = {
      id: "no-jobs",
      label: "Not hiring",
      kind: "signal",
      filter: 's.type == "job_post"',
      test: { op: "missing", steps: ["jobs"] },
      effect: { disqualify: true },
    };
    await createService("web", [MX_GOOGLE, JOB_POST, two, noJobs]);
    const c = await company("loman.example");
    const lead = await getLead(db, c.id, now);
    const evaluation = lead?.evaluations[0];
    expect(evaluation?.matches.map((m) => m.ruleId)).toEqual(["mx-google"]);
    const misses = evaluation?.misses ?? [];
    expect(misses.map((m) => [m.ruleId, m.reason.kind])).toEqual([
      ["job-post", "none"],
      ["two-mail", "short"],
      ["no-jobs", "pending"],
    ]);
    const short = misses[1]?.reason;
    expect(short?.kind === "short" && short.signals.map((s) => s.key)).toEqual([MX_KEY]);
    expect(short).toMatchObject({ needed: 2, found: 1 });
    expect(misses[2]).toMatchObject({ disqualify: true, reason: { steps: ["jobs"] } });
    expect(evaluation).toMatchObject({ score: 30, passed: true, disqualified: false });
  });

  test("a result stored without misses still lists its matches", async () => {
    const svc = await createService("web", [MX_GOOGLE, JOB_POST]);
    const c = await company("loman.example");
    await db
      .update(ruleResults)
      .set({ misses: sql`'[]'::jsonb` })
      .where(eq(ruleResults.serviceId, svc));
    const evaluation = (await getLead(db, c.id, now))?.evaluations[0];
    expect(evaluation?.matches.map((m) => m.ruleId)).toEqual(["mx-google"]);
    expect(evaluation?.misses).toEqual([]);
  });
});

describe("getLead facts", () => {
  const SIZE = sig({
    step: "facts",
    type: "team_size",
    value: { count: 2000, provider: "wikidata", sources: ["https://wikidata.example/Q1"] },
  });
  const HQ = sig({
    step: "facts",
    type: "headquarters",
    value: { country: "PT", provider: "wikidata", sources: ["https://wikidata.example/Q1"] },
  });

  test("the lead's facts are merged from its fact signals", async () => {
    const c = await company("loman.example", [{ signal: SIZE }, { signal: HQ }]);
    expect((await getLead(db, c.id, now))?.facts).toEqual({
      teamSize: 2000,
      hqCountry: "PT",
      region: "europe",
    });
  });

  test("two headquarters signals give the lead and the rules the same country", async () => {
    const other = sig({
      step: "facts",
      type: "headquarters",
      value: { country: "DE", provider: "site", sources: ["https://loman.example/about"] },
    });
    const c = await company("loman.example", [{ signal: HQ }, { signal: other }]);
    expect((await getLead(db, c.id, now))?.facts.hqCountry).toBe(
      (await evaluationInputs(db, c.id)).facts.hqCountry,
    );
  });

  test("the lead's facts leave out a flagged fact", async () => {
    const c = await company("loman.example", [{ signal: SIZE }, { signal: HQ }]);
    await db
      .insert(signalFlags)
      .values({ companyId: c.id, signalKey: signalKey(SIZE), signalType: "team_size" });
    expect((await getLead(db, c.id, now))?.facts).toEqual({ hqCountry: "PT", region: "europe" });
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
  test("a lead with an outstanding mark is evaluationPending and is not once the pass ran", async () => {
    const c = await company("pending.example");
    expect((await getLead(db, c.id, now))?.evaluationPending).toBe(false);
    await db.transaction((tx) => requestReevaluation(tx, c.id, now));
    expect((await getLead(db, c.id, now))?.evaluationPending).toBe(true);
    expect(await drainReevaluations(db, now)).toBe(1);
    expect((await getLead(db, c.id, now))?.evaluationPending).toBe(false);
  });
  test("a lead whose pass failed shows when it is retried, and no retry once that time has come", async () => {
    const c = await company("retry.example");
    await db.transaction((tx) => requestReevaluation(tx, c.id, now));
    const failing = async () => {
      throw new Error("pass broke");
    };
    await reevaluateRound(db, now, { logger: silentLogger, issues: noIssues }, failing);

    expect(await getLead(db, c.id, now)).toMatchObject({
      evaluationPending: true,
      evaluationRetryAt: "2026-12-01T10:00:30.000Z",
    });
    expect(await getLead(db, c.id, new Date(now.getTime() + 30_000))).toMatchObject({
      evaluationPending: true,
      evaluationRetryAt: null,
    });
  });
});

describe("lead research", () => {
  const MODEL = { provider: "openai", model: "deepseek-flash" } as const;
  const SOURCES = [
    { n: 1, url: "https://news.example/a", title: "A", citedText: "Loman raised." },
    { n: 2, url: "https://news.example/b", title: "B", citedText: "Loman hires." },
  ];
  const finished = new Date("2026-11-20T10:00:00Z");

  async function brief(companyId: string) {
    const [row] = await db
      .insert(companyResearch)
      .values({
        companyId,
        status: "done",
        ...MODEL,
        brief: "Loman raised [w1] and hires [w2].",
        sources: SOURCES,
        createdAt: finished,
        finishedAt: finished,
        expiresAt: new Date(finished.getTime() + 30 * DAY),
      })
      .returning({ id: companyResearch.id });
    if (!row) throw new Error("brief not stored");
    return row.id;
  }

  const attempt = (companyId: string, status: "failed" | "skipped", reason: string) =>
    db.insert(companyResearch).values({
      companyId,
      status,
      reason,
      ...MODEL,
      createdAt: finished,
      finishedAt: finished,
    });

  const trait = (answer: string, sources: string[]) =>
    sig({
      step: "research",
      type: "trait",
      url: sources[0] ?? "https://news.example/a",
      value: { trait: "usesLlmApis", answer, sources },
    });

  test("the lead shows its brief, sources and traits", async () => {
    const c = await company("loman.example", [
      { signal: MX },
      { signal: trait("yes", [SOURCES[0]?.url as string]) },
    ]);
    await brief(c.id);
    const research = (await getLead(db, c.id, now))?.research;
    expect(research).toMatchObject({
      state: "done",
      provider: "openai",
      model: "deepseek-flash",
      brief: "Loman raised [w1] and hires [w2].",
      expiresAt: new Date(finished.getTime() + 30 * DAY).toISOString(),
      traitsMissing: false,
    });
    const done = research?.state === "done" ? research : null;
    expect(done?.sources[0]?.url).toBe("https://news.example/a");
    expect(done?.traits).toEqual([
      { trait: "usesLlmApis", answer: "yes", reason: "", sources: [1] },
    ]);
  });

  test("the lead says why it was not researched", async () => {
    const c = await company("loman.example");
    expect((await getLead(db, c.id, now))?.research).toEqual({ state: "none" });
    await putLlmSettings(db, { research: MODEL });
    await attempt(c.id, "skipped", "disqualified");
    expect((await getLead(db, c.id, now))?.research).toEqual({
      state: "skipped",
      reason: "disqualified",
    });
    await attempt(c.id, "failed", "empty brief");
    await db
      .update(companyResearch)
      .set({ finishedAt: new Date(finished.getTime() + 1000) })
      .where(eq(companyResearch.status, "failed"));
    expect((await getLead(db, c.id, now))?.research).toEqual({
      state: "failed",
      reason: "empty brief",
    });
    await db.insert(jobs).values({
      type: "research",
      payload: {},
      status: "queued",
      maxAttempts: 3,
      companyId: c.id,
    });
    expect((await getLead(db, c.id, now))?.research).toEqual({ state: "waiting" });
  });

  test("a brief whose traits never landed says so", async () => {
    const c = await company("loman.example");
    const researchId = await brief(c.id);
    await db.insert(jobs).values({
      type: "traits",
      payload: { researchId },
      status: "failed",
      maxAttempts: 3,
      companyId: c.id,
    });
    const research = (await getLead(db, c.id, now))?.research;
    expect(research).toMatchObject({ state: "done", traitsMissing: true, traits: [] });
  });

  test("a brief with no traits and no traits job says its traits are missing", async () => {
    const c = await company("loman.example");
    await brief(c.id);
    expect((await getLead(db, c.id, now))?.research).toMatchObject({ traitsMissing: true });
  });

  test("a failed traits job with a blanked payload still says traits are missing", async () => {
    const c = await company("loman.example");
    await brief(c.id);
    await db.insert(jobs).values({
      type: "traits",
      payload: {},
      status: "failed",
      maxAttempts: 3,
      companyId: c.id,
    });
    expect((await getLead(db, c.id, now))?.research).toMatchObject({ traitsMissing: true });
  });

  test("a brief whose traits job is still queued is not missing its traits", async () => {
    const c = await company("loman.example");
    await brief(c.id);
    await db.insert(jobs).values({
      type: "traits",
      payload: {},
      status: "queued",
      maxAttempts: 3,
      companyId: c.id,
    });
    expect((await getLead(db, c.id, now))?.research).toMatchObject({ traitsMissing: false });
  });

  test("trait sources map to brief numbers", async () => {
    const c = await company("loman.example", [
      { signal: trait("yes", [SOURCES[1]?.url as string, "https://elsewhere.example/x"]) },
    ]);
    await brief(c.id);
    const research = (await getLead(db, c.id, now))?.research;
    expect(research?.state === "done" ? research.traits[0]?.sources : null).toEqual([2]);
  });

  test("a fit made while research waits marks the card not researched", async () => {
    const svc = await createService("web");
    const mark = (state: "waiting" | "none" | "done") =>
      state === "done"
        ? {
            state,
            researchId: crypto.randomUUID(),
            provider: "openai",
            model: "m",
            researchedAt: finished.toISOString(),
          }
        : { state };
    const notResearched: Record<string, boolean> = {};
    for (const state of ["waiting", "none", "done"] as const) {
      const c = await company(`${state}.example`);
      await insertFit(c.id, svc, {}, { research: mark(state) });
      const [card] = await leadCards(db, [c.id], now);
      notResearched[state] = card?.notResearched ?? false;
    }
    expect(notResearched).toEqual({ waiting: true, none: false, done: false });
  });

  test("an unresearched rule miss reaches the lead view", async () => {
    const rule: Rule = {
      id: "llm-apis",
      label: "Uses LLM APIs",
      kind: "fact",
      expr: 'company.usesLlmApis == "yes"',
      effect: { points: 10 },
    };
    await createService("web", [rule]);
    await putLlmSettings(db, { research: MODEL });
    const c = await company("loman.example");
    const lead = await getLead(db, c.id, now);
    expect(lead?.evaluations[0]?.misses[0]?.reason).toEqual({ kind: "unresearched" });
  });

  test("a disqualifier citing only web sources shows its citation and hides the lead", async () => {
    const svc = await createService("web");
    const c = await company("loman.example");
    const key = "web:abc123" as const;
    await insertFit(c.id, svc, {
      disqualifiers: [{ text: "Already has a team", citationKeys: [key] }],
      citations: [
        {
          source: "web",
          key,
          url: SOURCES[0]?.url as string,
          title: "A",
          citedText: "Loman has a team.",
          researchedAt: finished.toISOString(),
        },
      ],
    });
    const fit = (await getLead(db, c.id, now))?.fits[0];
    expect(fit?.latest.disqualifiers[0]).toMatchObject({
      counts: true,
      citations: [{ source: "web", url: SOURCES[0]?.url, citedText: "Loman has a team." }],
    });
    expect(fit?.ranks).toBe(false);
  });
});
