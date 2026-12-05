import { beforeEach, describe, expect, test } from "bun:test";
import { type Rule, type Service, type Signal, signalKey } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  type CitationSnapshot,
  companies,
  feedbackEvents,
  fits,
  flowResults,
  flowRuns,
  jobs,
  leads,
  leadTransitions,
  reevaluations,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
} from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { startFacts } from "../src/flows/facts";
import { applyStep } from "../src/flows/steps";
import { noIssues } from "../src/issues/record";
import {
  RulesDisqualifiedError,
  requalifyLead,
  requalifyService,
  setFlag,
  UnknownSignalError,
} from "../src/leads/actions";
import { DoNotContactPermanentError, LeadNotFoundError } from "../src/leads/errors";
import { transitionLead } from "../src/leads/lifecycle";
import { getLead, leadContext } from "../src/leads/read";
import { refreshLead } from "../src/leads/refresh";
import { enqueueFit, HIGH_PRIORITY } from "../src/qualify/enqueue";
import { sweepSettledFits } from "../src/qualify/sweep";
import { requestReevaluation } from "../src/reevaluation/mark";
import { evaluateCompany } from "../src/rules/evaluate";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  claimFor,
  drainReevaluations,
  insertFit as fixtureFit,
  lockWaits,
  QUALIFY_PROMPT,
  resetDb,
  seedUser,
  testDb,
  webSearchOffered,
} from "./helpers";

let db: Db;
let userId: string;
const now = new Date("2026-12-01T10:00:00Z");
const MINUTE = 60_000;
const later = (minutes: number) => new Date(now.getTime() + minutes * MINUTE);
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};
const NO_RAILS: Rule = {
  id: "no-rails",
  label: "Runs Rails",
  kind: "signal",
  filter: 's.type == "tech" && s.value.name == "Rails"',
  test: { op: "exists" },
  effect: { disqualify: true },
};

const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  evidence: "MX 1 aspmx.l.google.example",
  observedAt: "2026-12-01T08:00:00.000Z",
};
const RAILS: Signal = {
  step: "http",
  type: "tech",
  value: { name: "Rails" },
  url: "https://loman.example",
  strength: "weak",
  observedAt: "2026-12-01T08:30:00.000Z",
};
const GONE: Signal = {
  step: "jobs",
  type: "job_post",
  value: { board: "lever", title: "Salesman", keywords: [] },
  url: "https://jobs.example/loman/1",
  strength: "medium",
  observedAt: "2026-11-20T08:00:00.000Z",
};
const MX_KEY = signalKey(MX);

async function createService(slug: string, rules: Rule[] = [MX_GOOGLE]) {
  const input: Service = {
    slug,
    name: `Service ${slug}`,
    pitch: "pitch",
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 1,
    active: true,
    rules,
    llmThreshold: 25,
  };
  const [row] = await db
    .insert(services)
    .values({ ...input, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company with the stored signals, evaluated against the active services, with finished facts unless `facts` is false. */
async function company(domain: string, list: Signal[] = [MX], opts: { facts?: boolean } = {}) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  if (list.length > 0) {
    const rows = list.map((s) => ({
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
    await db.insert(signals).values(rows);
    await db
      .insert(signalFirstSeen)
      .values(rows.map((r) => ({ companyId: row.id, key: r.key, firstSeenAt: r.observedAt })));
  }
  await db.transaction((tx) => evaluateCompany(tx, row.id, now));
  if (opts.facts !== false) await factsDone(db, row.id, now);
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

const PAGE: CitationSnapshot = {
  source: "page",
  key: "page:https://loman.example/about",
  url: "https://loman.example/about",
  kind: "about",
  excerpt: "We sell on a smile and a shoeshine.",
  fetchedAt: "2026-12-01T08:00:00.000Z",
};

async function insertFit(
  companyId: string,
  serviceId: string,
  over: Partial<Omit<typeof fits.$inferInsert, "snapshot">> = {},
) {
  const row = await fixtureFit(db, {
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
  });
  await db.transaction((tx) => refreshLead(tx, companyId, now));
  return row;
}

async function ruleScoreOf(companyId: string, serviceId: string) {
  const [row] = await db
    .select({ score: ruleResults.score })
    .from(ruleResults)
    .where(and(eq(ruleResults.companyId, companyId), eq(ruleResults.serviceId, serviceId)));
  return row?.score;
}

function eventsOf(companyId: string) {
  return db
    .select()
    .from(feedbackEvents)
    .where(eq(feedbackEvents.companyId, companyId))
    .orderBy(asc(feedbackEvents.createdAt));
}

function fitJobs() {
  return db.select().from(jobs).where(eq(jobs.type, "qualify_fit"));
}

async function claimOne(at = now) {
  const { id: workerId } = await createWorkerToken(db, `llm-${crypto.randomUUID()}`);
  return claimFor(db, workerId, LLM_CAPS, 1, 60, { now: at, prompts: [QUALIFY_PROMPT] });
}

/** The lead context as stored in jsonb. */
async function shown(companyId: string) {
  return JSON.parse(JSON.stringify(await leadContext(db, companyId, now)));
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  userId = (await seedUser(db)).id;
});

describe("setFlag", () => {
  test("a flag evaluates inline and settles an outstanding mark", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await db.transaction((tx) => requestReevaluation(tx, c.id, now));

    await setFlag(db, c.id, MX_KEY, true, later(1));

    expect(await ruleScoreOf(c.id, web)).toBe(0);
    const [mark] = await db
      .select({ requested: reevaluations.requested, done: reevaluations.done })
      .from(reevaluations)
      .where(eq(reevaluations.companyId, c.id));
    expect(mark).toEqual({ requested: 1, done: 1 });
  });

  test("a flag still marks fits due while only a held mark is outstanding", async () => {
    await createService("web");
    const c = await company("loman.example", [MX, RAILS]);
    await db.transaction((tx) => requestReevaluation(tx, c.id, now, { holdFits: true }));
    await db.update(leads).set({ fitsCheckedAt: now }).where(eq(leads.companyId, c.id));

    await setFlag(db, c.id, signalKey(RAILS), true, later(1));

    const [lead] = await db
      .select({ fitsCheckedAt: leads.fitsCheckedAt })
      .from(leads)
      .where(eq(leads.companyId, c.id));
    expect(lead?.fitsCheckedAt).toBeNull();
  });

  test("flag drops the rule score and unflag restores it", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    expect(await ruleScoreOf(c.id, web)).toBe(30);
    await setFlag(db, c.id, MX_KEY, true, now);
    expect(await ruleScoreOf(c.id, web)).toBe(0);
    await setFlag(db, c.id, MX_KEY, false, later(1));
    expect(await ruleScoreOf(c.id, web)).toBe(30);
  });

  test("flag records a feedback event with the key and the lead's score, breakdown and fit as shown", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    const fit = await insertFit(c.id, web);
    const before = await shown(c.id);
    await setFlag(db, c.id, MX_KEY, true, now);
    const [event] = await eventsOf(c.id);
    expect(event).toEqual(
      expect.objectContaining({ kind: "flag", signalKey: MX_KEY, createdAt: now }),
    );
    expect(event?.context).toEqual(before);
    expect(event?.context).toMatchObject({
      score: 80,
      fits: [
        {
          fitId: fit.id,
          score: 80,
          rationale: [{ text: "Runs on Google mail", citationKeys: [MX_KEY] }],
          citations: [{ key: MX_KEY, source: "signal" }],
        },
      ],
    });
    expect(before.breakdown.length).toBeGreaterThan(0);
  });

  test("a flag records the fit as shown and leaves a new current fit listing the key", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    const fit = await insertFit(c.id, web);
    await setFlag(db, c.id, MX_KEY, true, later(1));
    const [event] = await eventsOf(c.id);
    expect(event?.context).toMatchObject({ fits: [{ fitId: fit.id }] });
    const current = await db
      .select()
      .from(fits)
      .where(and(eq(fits.companyId, c.id), isNull(fits.supersededAt)));
    expect(current).toHaveLength(1);
    expect(current[0]?.id).not.toBe(fit.id);
    expect(current[0]?.snapshot).toMatchObject({ trigger: "signal_flagged", flagged: [MX_KEY] });
    const lead = await getLead(db, c.id, later(1));
    expect(lead?.fits).toMatchObject([{ total: 2, latest: { createdAt: later(1).toISOString() } }]);
  });

  test("a signal no longer seen can be flagged from its fit snapshot", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    const goneKey = signalKey(GONE);
    await insertFit(c.id, web, {
      rationale: [{ text: "Was hiring", citationKeys: [MX_KEY, goneKey] }],
      citations: [snapshot(MX), snapshot(GONE)],
    });
    await setFlag(db, c.id, goneKey, true, now);
    const [event] = await eventsOf(c.id);
    expect(event).toMatchObject({ kind: "flag", signalKey: goneKey });
  });

  test("flagging an unknown key fails with UnknownSignalError", async () => {
    await createService("web");
    const c = await company("loman.example");
    await expect(setFlag(db, c.id, "tech:cobol", true, now)).rejects.toThrow(UnknownSignalError);
    expect(await eventsOf(c.id)).toHaveLength(0);
  });

  test("flagging a page citation fails with UnknownSignalError", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, web, {
      rationale: [{ text: "Says so on the about page", citationKeys: [PAGE.key] }],
      citations: [PAGE],
    });
    await expect(setFlag(db, c.id, PAGE.key, true, now)).rejects.toThrow(UnknownSignalError);
  });

  test("flagging an unknown company fails with LeadNotFoundError", async () => {
    await expect(setFlag(db, crypto.randomUUID(), MX_KEY, true, now)).rejects.toThrow(
      LeadNotFoundError,
    );
  });

  test("a flag survives re-enrichment", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await setFlag(db, c.id, MX_KEY, true, now);
    await db.transaction((tx) =>
      applyStep(
        tx,
        {
          id: crypto.randomUUID(),
          type: "enrich_dns",
          payload: { domain: "loman.example" },
          result: { signals: [{ ...MX, observedAt: later(5).toISOString() }] },
          flowNode: "enrich_dns",
          priority: 0,
          companyId: c.id,
          sessionId: null,
        },
        later(5),
        { logger: silentLogger, issues: noIssues, afterCommit: () => {} },
      ),
    );
    await drainReevaluations(db, later(5));
    const flags = await db.select().from(signalFlags).where(eq(signalFlags.companyId, c.id));
    expect(flags.map((f) => f.signalKey)).toEqual([MX_KEY]);
    expect(await ruleScoreOf(c.id, web)).toBe(0);
  });

  test("flagging the signal a disqualify rule matched queues the service's fit on the next sweep", async () => {
    const web = await createService("web", [MX_GOOGLE, NO_RAILS]);
    const c = await company("loman.example", [MX, RAILS]);
    expect(await sweepSettledFits(db, now)).toBe(0);

    await setFlag(db, c.id, signalKey(RAILS), true, later(1));

    expect(await sweepSettledFits(db, later(2))).toBe(1);
    expect((await fitJobs()).map((j) => j.idempotencyKey)).toEqual([`fit:${c.id}:${web}`]);
  });

  test("feedback events are append-only", async () => {
    await createService("web");
    const c = await company("loman.example");
    await setFlag(db, c.id, MX_KEY, true, now);
    await setFlag(db, c.id, MX_KEY, false, later(1));
    await setFlag(db, c.id, MX_KEY, true, later(2));
    const events = await eventsOf(c.id);
    expect(events.map((e) => e.kind)).toEqual(["flag", "unflag", "flag"]);
  });
});

describe("requalifyLead", () => {
  test("re-qualify enqueues at high priority, due now, ahead of automatic fit jobs", async () => {
    const web = await createService("web");
    const auto = await company("auto.example");
    const asked = await company("loman.example");
    await db.transaction((tx) =>
      enqueueFit(tx, auto.id, web, later(-60), { priority: 30, expedite: false, trigger: "first" }),
    );
    expect(await requalifyLead(db, asked.id, undefined, now, userId)).toEqual({
      queued: 1,
      skipped: [],
    });
    const [job] = await claimOne();
    expect(job?.payload).toMatchObject({ companyId: asked.id, serviceId: web });
    const [row] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.id, job?.id as string));
    expect(row?.priority).toBe(HIGH_PRIORITY + 30);
    const [event] = await eventsOf(asked.id);
    expect(event).toMatchObject({ kind: "requalify", serviceId: web });
  });

  test("re-qualify of one lead queues its fit while a facts step is queued", async () => {
    const web = await createService("web");
    const waiting = await company("waiting.example");
    const search = { query: "waiting", maxResults: 5, excludeDomains: [waiting.domain] };
    await db.transaction((tx) =>
      enqueueStep(tx, waiting, "search", "web_search", search, later(-180)),
    );

    expect(await requalifyLead(db, waiting.id, "web", later(1), userId)).toEqual({
      queued: 1,
      skipped: [],
    });

    const [job] = await fitJobs();
    expect(job?.idempotencyKey).toBe(`fit:${waiting.id}:${web}`);
  });

  test("re-qualify of a lead whose automatic job is backing off runs now", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await db.transaction((tx) =>
      enqueueFit(tx, c.id, web, now, { priority: 30, expedite: false, trigger: "first" }),
    );
    await db
      .update(jobs)
      .set({ runAfter: later(10) })
      .where(eq(jobs.type, "qualify_fit"));
    expect(await claimOne()).toHaveLength(0);
    await requalifyLead(db, c.id, "web", now, userId);
    const [job] = await claimOne();
    expect(job?.payload).toMatchObject({ companyId: c.id, serviceId: web });
    expect(await fitJobs()).toHaveLength(1);
  });

  test("re-qualify of a disqualified service is refused", async () => {
    await createService("web", [MX_GOOGLE, NO_RAILS]);
    const c = await company("loman.example", [MX, RAILS]);
    await expect(requalifyLead(db, c.id, "web", now, userId)).rejects.toThrow(
      RulesDisqualifiedError,
    );
    expect(await fitJobs()).toHaveLength(0);
    expect(await eventsOf(c.id)).toHaveLength(0);
  });

  test("re-qualify without a service queues every passing service", async () => {
    const web = await createService("web");
    const ops = await createService("ops");
    await createService("rails-shop", [NO_RAILS]);
    const c = await company("loman.example");
    expect(await requalifyLead(db, c.id, undefined, now, userId)).toEqual({
      queued: 2,
      skipped: [],
    });
    const serviceIds = (await fitJobs()).map((j) => (j.payload as { serviceId: string }).serviceId);
    expect(serviceIds.sort()).toEqual([web, ops].sort());
    expect(await eventsOf(c.id)).toHaveLength(2);
  });

  test("re-qualify of a lead whose fit is running reports it and records the request", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await db.transaction((tx) =>
      enqueueFit(tx, c.id, web, now, { priority: 30, expedite: false, trigger: "first" }),
    );
    expect(await claimOne()).toHaveLength(1);
    expect(await requalifyLead(db, c.id, "web", later(1), userId)).toEqual({
      queued: 0,
      skipped: [{ service: "web", reason: "running" }],
    });
    expect(await fitJobs()).toHaveLength(1);
    const [event] = await eventsOf(c.id);
    expect(event).toMatchObject({ kind: "requalify", serviceId: web });
    expect(event?.context).toMatchObject({ outcome: "running", score: null });
  });
});

async function historyOf(companyId: string) {
  return db
    .select({
      from: leadTransitions.fromStatus,
      to: leadTransitions.toStatus,
      actor: leadTransitions.actor,
      reset: leadTransitions.reset,
      reason: leadTransitions.reason,
      userId: leadTransitions.userId,
    })
    .from(leadTransitions)
    .where(eq(leadTransitions.companyId, companyId))
    .orderBy(asc(leadTransitions.at), asc(leadTransitions.id));
}

async function leadOf(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  if (!row) throw new Error("lead missing");
  return row;
}

const isProspect = async (companyId: string) => (await getLead(db, companyId, now))?.prospect;

const contact = (companyId: string, at: Date) =>
  transitionLead(db, companyId, { to: "contacted", services: ["web"] }, at, userId);

describe("re-qualify resets a lead", () => {
  test("reset from talking makes the lead a prospect in new, records a user transition with reset true and queues a fit at the manual priority", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await contact(c.id, now);
    await transitionLead(db, c.id, { to: "talking", services: [] }, later(1), userId);
    expect(await isProspect(c.id)).toBe(false);

    expect(await requalifyLead(db, c.id, undefined, later(2), userId)).toEqual({
      queued: 1,
      skipped: [],
    });

    expect(await leadOf(c.id)).toEqual(
      expect.objectContaining({
        status: "new",
        statusReason: null,
        statusAt: later(2),
        userActedAt: now,
      }),
    );
    expect((await historyOf(c.id)).at(-1)).toEqual({
      from: "talking",
      to: "new",
      actor: "user",
      reset: true,
      reason: null,
      userId,
    });
    expect(await isProspect(c.id)).toBe(true);
    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    expect(job).toMatchObject({ priority: HIGH_PRIORITY + 30, payload: { serviceId: web } });
  });

  test('a user transition whose typed reason is "re-qualified" is not a reset', async () => {
    await createService("web");
    const c = await company("loman.example");
    await contact(c.id, now);
    await transitionLead(
      db,
      c.id,
      { to: "cold", services: [], reason: "re-qualified" },
      later(1),
      userId,
    );

    expect((await historyOf(c.id)).at(-1)).toMatchObject({ to: "cold", reset: false });
    expect(await isProspect(c.id)).toBe(false);
  });

  test("a lead contacted again after a reset is no prospect once cold", async () => {
    await createService("web");
    const c = await company("loman.example");
    await contact(c.id, now);
    await requalifyLead(db, c.id, undefined, later(1), userId);
    expect(await isProspect(c.id)).toBe(true);
    await contact(c.id, later(2));
    await transitionLead(db, c.id, { to: "cold", services: [] }, later(3), userId);

    expect(await isProspect(c.id)).toBe(false);
  });

  test("reset from do_not_contact works, and from disqualified", async () => {
    await createService("web");
    const banned = await company("banned.example");
    await transitionLead(db, banned.id, { to: "do_not_contact", services: [] }, now, userId);
    const dropped = await company("dropped.example");
    await transitionLead(db, dropped.id, { to: "disqualified", services: [] }, now, userId);

    for (const c of [banned, dropped]) {
      expect(await requalifyLead(db, c.id, undefined, later(1), userId)).toEqual({
        queued: 1,
        skipped: [],
      });
      expect(await leadOf(c.id)).toEqual(
        expect.objectContaining({ status: "new", statusAt: later(1) }),
      );
      expect((await historyOf(c.id)).at(-1)).toMatchObject({ to: "new", reset: true });
      expect(await isProspect(c.id)).toBe(true);
    }
  });

  test("Re-qualify on a prospect writes no transition and queues a fresh fit", async () => {
    await createService("web");
    const c = await company("loman.example");
    await transitionLead(db, c.id, { to: "cold", services: [] }, now, userId);
    const before = await historyOf(c.id);

    expect(await requalifyLead(db, c.id, undefined, later(1), userId)).toEqual({
      queued: 1,
      skipped: [],
    });

    expect(await historyOf(c.id)).toEqual(before);
    expect(await leadOf(c.id)).toEqual(expect.objectContaining({ status: "cold", statusAt: now }));
  });

  test("a reset with its service's rules disqualifying writes nothing", async () => {
    await createService("web", [MX_GOOGLE, NO_RAILS]);
    const c = await company("loman.example", [MX, RAILS]);
    await contact(c.id, now);
    const before = await historyOf(c.id);

    await expect(requalifyLead(db, c.id, "web", later(1), userId)).rejects.toThrow(
      RulesDisqualifiedError,
    );

    expect(await historyOf(c.id)).toEqual(before);
    expect((await leadOf(c.id)).status).toBe("contacted");
  });
});

describe("a user move back to ready", () => {
  test("from contacted is a reset: a prospect in ready, a user transition with reset true and a fit at the manual priority", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await contact(c.id, now);

    const row = await transitionLead(db, c.id, { to: "ready", services: [] }, later(1), userId);

    expect(row).toMatchObject({ from: "contacted", to: "ready", reset: true });
    expect((await historyOf(c.id)).at(-1)).toMatchObject({ to: "ready", reset: true, userId });
    expect(await leadOf(c.id)).toEqual(
      expect.objectContaining({ status: "ready", statusAt: later(1) }),
    );
    expect(await isProspect(c.id)).toBe(true);
    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    expect(job).toMatchObject({ priority: HIGH_PRIORITY + 30, payload: { serviceId: web } });
    expect((await eventsOf(c.id)).map((e) => e.kind).sort()).toEqual([
      "contacted",
      "ready",
      "requalify",
    ]);
  });

  test("from disqualified is a reset", async () => {
    await createService("web");
    const c = await company("loman.example");
    await transitionLead(db, c.id, { to: "disqualified", services: [] }, now, userId);

    const row = await transitionLead(db, c.id, { to: "ready", services: [] }, later(1), userId);

    expect(row).toMatchObject({ to: "ready", reset: true });
    expect(await isProspect(c.id)).toBe(true);
    expect(await fitJobs()).toHaveLength(1);
  });

  test("from do_not_contact is a reset; any other move from it is still refused", async () => {
    await createService("web");
    const c = await company("loman.example");
    await transitionLead(db, c.id, { to: "do_not_contact", services: [] }, now, userId);
    await expect(
      transitionLead(db, c.id, { to: "cold", services: [] }, later(1), userId),
    ).rejects.toThrow(DoNotContactPermanentError);

    const row = await transitionLead(db, c.id, { to: "ready", services: [] }, later(2), userId);

    expect(row).toMatchObject({ from: "do_not_contact", to: "ready", reset: true });
    expect(await leadOf(c.id)).toMatchObject({ status: "ready" });
    expect(await fitJobs()).toHaveLength(1);
  });

  test("from cold never contacted is a plain move that queues nothing", async () => {
    await createService("web");
    const c = await company("loman.example");
    await transitionLead(db, c.id, { to: "cold", services: [] }, now, userId);

    const row = await transitionLead(db, c.id, { to: "ready", services: [] }, later(1), userId);

    expect(row).toMatchObject({ from: "cold", to: "ready", reset: false });
    expect(await isProspect(c.id)).toBe(true);
    expect(await fitJobs()).toEqual([]);
  });

  test("of a lead whose fit is running reports nothing queued and keeps the leased job", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await db.transaction((tx) =>
      enqueueFit(tx, c.id, web, now, { priority: 30, expedite: false, trigger: "first" }),
    );
    expect(await claimOne()).toHaveLength(1);
    await contact(c.id, now);

    await transitionLead(db, c.id, { to: "ready", services: [] }, later(1), userId);

    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    expect(job?.status).toBe("leased");
    const requalified = (await eventsOf(c.id)).filter((e) => e.kind === "requalify");
    expect(requalified.map((e) => (e.context as { outcome: string }).outcome)).toEqual(["running"]);
  });
});

describe("re-qualify triggers", () => {
  test("Re-qualify on a lead is requalified, and the service-wide requalify too", async () => {
    await createService("web");
    const one = await company("loman.example");
    const all = await company("charley.example");

    await requalifyLead(db, one.id, "web", now, userId);
    await requalifyService(db, "web", later(1));

    const triggers = (await fitJobs()).map((j) => [
      (j.payload as { companyId: string }).companyId,
      (j.payload as { trigger?: string }).trigger,
    ]);
    expect(triggers.sort()).toEqual(
      [
        [one.id, "requalified"],
        [all.id, "requalified"],
      ].sort(),
    );
  });
});

describe("requalifyService", () => {
  test("re-qualify affected leads skips leads a user moved", async () => {
    const web = await createService("web");
    const passing = await company("passing.example");
    const fitOnly = await company("fit-only.example", []);
    await insertFit(fitOnly.id, web);
    await company("failing.example", []);
    const dropped = await company("dropped.example");
    await transitionLead(db, dropped.id, { to: "disqualified", services: [] }, now, userId);
    const banned = await company("banned.example");
    await transitionLead(db, banned.id, { to: "do_not_contact", services: [] }, now, userId);
    expect(await requalifyService(db, "web", later(1))).toEqual({ queued: 2, skipped: [] });
    const queued = (await fitJobs()).map((j) => (j.payload as { companyId: string }).companyId);
    expect(queued.sort()).toEqual([passing.id, fitOnly.id].sort());
    const [row] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.idempotencyKey, `fit:${passing.id}:${web}`));
    expect(row?.priority).toBe(HIGH_PRIORITY + 30);
    const [event] = await eventsOf(passing.id);
    expect(event?.context).toMatchObject({ outcome: "queued" });
  });

  test("the service-wide requalify queues fits for prospects only", async () => {
    await createService("web");
    const ready = await company("ready.example");
    await transitionLead(db, ready.id, { to: "ready", services: [] }, now, userId);
    const cold = await company("cold.example");
    await transitionLead(db, cold.id, { to: "cold", services: [] }, now, userId);
    const contacted = await company("contacted.example");
    await transitionLead(db, contacted.id, { to: "contacted", services: ["web"] }, now, userId);
    const lapsed = await company("lapsed.example");
    await transitionLead(db, lapsed.id, { to: "contacted", services: ["web"] }, now, userId);
    await transitionLead(db, lapsed.id, { to: "cold", services: [] }, later(1), userId);

    expect(await requalifyService(db, "web", later(2))).toEqual({ queued: 2, skipped: [] });

    const queued = (await fitJobs()).map((j) => (j.payload as { companyId: string }).companyId);
    expect(queued.sort()).toEqual([ready.id, cold.id].sort());
  });

  test("re-qualify affected leads reports leads whose fit is running", async () => {
    const web = await createService("web");
    const running = await company("running.example");
    await db.transaction((tx) =>
      enqueueFit(tx, running.id, web, now, { priority: 30, expedite: false, trigger: "first" }),
    );
    expect(await claimOne()).toHaveLength(1);
    await company("waiting.example");
    expect(await requalifyService(db, "web", later(1))).toEqual({
      queued: 1,
      skipped: [{ service: "web", reason: "running" }],
    });
    const [event] = await eventsOf(running.id);
    expect(event?.context).toMatchObject({ outcome: "running" });
  });

  test("service re-qualify skips companies waiting on facts", async () => {
    const web = await createService("web");
    const done = await company("done.example");
    const waiting = await company("waiting.example");
    const search = { query: "waiting", maxResults: 5, excludeDomains: [waiting.domain] };
    await db.transaction((tx) =>
      enqueueStep(tx, waiting, "search", "web_search", search, later(-180)),
    );
    await webSearchOffered(db, later(1));

    expect(await requalifyService(db, "web", later(1))).toEqual({
      queued: 1,
      skipped: [{ service: "web", reason: "waiting_for_facts" }],
    });

    const queued = (await fitJobs()).map((j) => (j.payload as { companyId: string }).companyId);
    expect(queued).toEqual([done.id]);
    const [event] = await eventsOf(waiting.id);
    expect(event).toMatchObject({ serviceId: web, context: { outcome: "waiting_for_facts" } });
  });

  test("service re-qualify of a fitted company mid facts run queues its fit", async () => {
    const web = await createService("web");
    const fitted = await company("fitted.example");
    await insertFit(fitted.id, web);
    const search = { query: "fitted", maxResults: 5, excludeDomains: [fitted.domain] };
    await db.transaction((tx) =>
      enqueueStep(tx, fitted, "search", "web_search", search, later(-180)),
    );

    expect(await requalifyService(db, "web", later(1))).toEqual({ queued: 1, skipped: [] });

    const [job] = await fitJobs();
    expect(job?.idempotencyKey).toBe(`fit:${fitted.id}:${web}`);
  });

  test("service re-qualify starts the facts run of a company with none and queues no fit; the sweep fits it once the run ends", async () => {
    const web = await createService("web");
    const fresh = await company("fresh.example", [MX], { facts: false });
    await db.update(leads).set({ fitsCheckedAt: now }).where(eq(leads.companyId, fresh.id));
    await webSearchOffered(db, later(1));

    expect(await requalifyService(db, "web", later(1))).toEqual({
      queued: 0,
      skipped: [{ service: "web", reason: "waiting_for_facts" }],
    });

    const [run] = await db.select().from(flowRuns).where(eq(flowRuns.companyId, fresh.id));
    expect(run?.startedAt).toEqual(later(1));
    const steps = await db
      .select({ flowNode: jobs.flowNode, status: jobs.status })
      .from(jobs)
      .where(and(eq(jobs.companyId, fresh.id), inArray(jobs.flowNode, ["wikidata", "search"])))
      .orderBy(jobs.flowNode);
    expect(steps).toEqual([
      { flowNode: "search", status: "queued" },
      { flowNode: "wikidata", status: "queued" },
    ]);
    expect(await fitJobs()).toEqual([]);

    await db.update(jobs).set({ status: "failed" }).where(eq(jobs.companyId, fresh.id));
    await drainReevaluations(db, later(2));
    expect(await sweepSettledFits(db, later(120))).toBe(1);
    const [fit] = await fitJobs();
    expect(fit?.idempotencyKey).toBe(`fit:${fresh.id}:${web}`);
  });

  test("a crawl landing site and starting the run while service re-qualify starts the same run does not deadlock", async () => {
    await createService("web");
    const fresh = await company("fresh.example", [MX], { facts: false });
    await db
      .insert(flowResults)
      .values({ companyId: fresh.id, node: "site", data: {}, landedAt: now });
    const site = and(eq(flowResults.companyId, fresh.id), eq(flowResults.node, "site"));
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    // Stands in for a crawl landing: it stores site, then starts the run, and never locks the company.
    const crawl = db.transaction(async (tx) => {
      await tx
        .update(flowResults)
        .set({ landedAt: later(2) })
        .where(site);
      held();
      await gate;
      await startFacts(tx, fresh, later(2));
    });
    await holding;
    const requalifying = requalifyService(db, "web", later(1));
    try {
      await lockWaits(db, 1, requalifying);
    } finally {
      release();
    }

    await crawl;
    expect(await requalifying).toEqual({
      queued: 0,
      skipped: [{ service: "web", reason: "waiting_for_facts" }],
    });
    const runs = await db.select().from(flowRuns).where(eq(flowRuns.companyId, fresh.id));
    expect(runs.map((r) => r.startedAt)).toEqual([later(2)]);
    expect(await fitJobs()).toEqual([]);
  }, 15_000);
});
