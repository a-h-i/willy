import { beforeEach, describe, expect, test } from "bun:test";
import { type Rule, type Service, type Signal, signalKey } from "@willy/shared";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  type CitationSnapshot,
  companies,
  feedbackEvents,
  fits,
  jobs,
  leads,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
} from "../src/db/schema";
import { applyDns } from "../src/enrich/appliers";
import { claim } from "../src/jobs/queue";
import {
  DoNotContactPermanentError,
  LeadNotFoundError,
  RulesDisqualifiedError,
  requalifyLead,
  requalifyService,
  setFlag,
  setManualStatus,
  UnknownSignalError,
} from "../src/leads/actions";
import { leadContext } from "../src/leads/read";
import { enqueueFit, HIGH_PRIORITY } from "../src/qualify/enqueue";
import { sweepSettledFits } from "../src/qualify/sweep";
import { evaluateCompany } from "../src/rules/evaluate";
import { sweepRules } from "../src/rules/sweep";
import { putLlmSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import { resetDb, testDb } from "./helpers";

let db: Db;
const now = new Date("2026-12-01T10:00:00Z");
const MINUTE = 60_000;
const later = (minutes: number) => new Date(now.getTime() + minutes * MINUTE);
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];
const quiet = { error: () => {} };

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
  const [row] = await db.insert(services).values(input).returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company with the stored signals, evaluated against the active services. */
async function company(domain: string, list: Signal[] = [MX]) {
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
  return claim(db, workerId, LLM_CAPS, 1, 60, { now: at });
}

/** The lead context as stored in jsonb. */
async function shown(companyId: string) {
  return JSON.parse(JSON.stringify(await leadContext(db, companyId, now)));
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("setFlag", () => {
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
    expect(event).toMatchObject({ kind: "flag", signalKey: MX_KEY, createdAt: now });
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
      applyDns(
        tx,
        {
          id: crypto.randomUUID(),
          type: "enrich_dns",
          payload: { domain: "loman.example" },
          result: { signals: [{ ...MX, observedAt: later(5).toISOString() }] },
        },
        later(5),
      ),
    );
    const flags = await db.select().from(signalFlags).where(eq(signalFlags.companyId, c.id));
    expect(flags.map((f) => f.signalKey)).toEqual([MX_KEY]);
    expect(await ruleScoreOf(c.id, web)).toBe(0);
  });

  test("flagging the signal a disqualify rule matched queues the service's fit on the next sweep", async () => {
    const web = await createService("web", [MX_GOOGLE, NO_RAILS]);
    const c = await company("loman.example", [MX, RAILS]);
    expect(await sweepSettledFits(db, now, quiet)).toBe(0);

    await setFlag(db, c.id, signalKey(RAILS), true, later(1));

    expect(await sweepSettledFits(db, later(2), quiet)).toBe(1);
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

describe("setManualStatus", () => {
  test("not-a-fit keeps its reason and time", async () => {
    await createService("web");
    const c = await company("loman.example");
    await setManualStatus(db, c.id, "not_a_fit", "Too small", now);
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, c.id));
    expect(lead).toMatchObject({
      manualStatus: "not_a_fit",
      manualReason: "Too small",
      manualStatusAt: now,
    });
    const [event] = await eventsOf(c.id);
    expect(event).toMatchObject({ kind: "not_a_fit", reason: "Too small" });
  });

  test("not-a-fit records the fit's model and prompt version in its context", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await insertFit(c.id, web, { model: "qwen3:14b", promptVersion: "qualify-v2" });
    await setManualStatus(db, c.id, "not_a_fit", "Wrong market", now);
    const [event] = await eventsOf(c.id);
    expect(event?.context).toMatchObject({
      status: "qualified",
      fits: [{ serviceSlug: "web", model: "qwen3:14b", promptVersion: "qualify-v2" }],
    });
  });

  test("do-not-contact cannot be cleared", async () => {
    await createService("web");
    const c = await company("loman.example");
    await setManualStatus(db, c.id, "do_not_contact", null, now);
    await expect(setManualStatus(db, c.id, null, null, later(1))).rejects.toThrow(
      DoNotContactPermanentError,
    );
    await expect(
      setManualStatus(db, c.id, "not_a_fit", "Changed my mind", later(1)),
    ).rejects.toThrow(DoNotContactPermanentError);
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, c.id));
    expect(lead?.manualStatus).toBe("do_not_contact");
    expect((await eventsOf(c.id)).map((e) => e.kind)).toEqual(["do_not_contact"]);
  });

  test("setting do-not-contact again keeps its original time and reason", async () => {
    await createService("web");
    const c = await company("loman.example");
    await setManualStatus(db, c.id, "do_not_contact", "Asked us not to call", now);
    await setManualStatus(db, c.id, "do_not_contact", null, later(1));
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, c.id));
    expect(lead).toMatchObject({
      manualStatus: "do_not_contact",
      manualReason: "Asked us not to call",
      manualStatusAt: now,
    });
    expect((await eventsOf(c.id)).map((e) => e.kind)).toEqual(["do_not_contact"]);
  });

  test("automation leaves a stored not-a-fit untouched", async () => {
    await createService("web");
    const c = await company("loman.example");
    await db
      .update(companies)
      .set({ lastEnrichedAt: later(-120) })
      .where(eq(companies.id, c.id));
    await setManualStatus(db, c.id, "not_a_fit", "Too small", now);
    await db.transaction((tx) => evaluateCompany(tx, c.id, later(1)));
    await db.update(leads).set({ rulesEvaluatedAt: null }).where(eq(leads.companyId, c.id));
    expect(await sweepRules(db, later(2), quiet)).toBe(1);
    expect(await sweepSettledFits(db, later(3), quiet)).toBe(0);
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, c.id));
    expect(lead).toMatchObject({
      manualStatus: "not_a_fit",
      manualReason: "Too small",
      manualStatusAt: now,
    });
    expect(await fitJobs()).toHaveLength(0);
  });

  test("clearing not-a-fit records clear_status and removes the reason", async () => {
    await createService("web");
    const c = await company("loman.example");
    await setManualStatus(db, c.id, "not_a_fit", "Too small", now);
    await setManualStatus(db, c.id, null, null, later(1));
    const [lead] = await db.select().from(leads).where(eq(leads.companyId, c.id));
    expect(lead).toMatchObject({ manualStatus: null, manualReason: null, manualStatusAt: null });
    expect((await eventsOf(c.id)).map((e) => e.kind)).toEqual(["not_a_fit", "clear_status"]);
  });
});

describe("requalifyLead", () => {
  test("re-qualify enqueues at high priority, due now, ahead of automatic fit jobs", async () => {
    const web = await createService("web");
    const auto = await company("auto.example");
    const asked = await company("loman.example");
    await db.transaction((tx) =>
      enqueueFit(tx, auto.id, web, later(-60), { priority: 30, expedite: false }),
    );
    expect(await requalifyLead(db, asked.id, undefined, now)).toEqual({ queued: 1, skipped: [] });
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

  test("re-qualify of a lead whose automatic job is backing off runs now", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await db.transaction((tx) => enqueueFit(tx, c.id, web, now, { priority: 30, expedite: false }));
    await db
      .update(jobs)
      .set({ runAfter: later(10) })
      .where(eq(jobs.type, "qualify_fit"));
    expect(await claimOne()).toHaveLength(0);
    await requalifyLead(db, c.id, "web", now);
    const [job] = await claimOne();
    expect(job?.payload).toMatchObject({ companyId: c.id, serviceId: web });
    expect(await fitJobs()).toHaveLength(1);
  });

  test("re-qualify of a disqualified service is refused", async () => {
    await createService("web", [MX_GOOGLE, NO_RAILS]);
    const c = await company("loman.example", [MX, RAILS]);
    await expect(requalifyLead(db, c.id, "web", now)).rejects.toThrow(RulesDisqualifiedError);
    expect(await fitJobs()).toHaveLength(0);
    expect(await eventsOf(c.id)).toHaveLength(0);
  });

  test("re-qualify without a service queues every passing service", async () => {
    const web = await createService("web");
    const ops = await createService("ops");
    await createService("rails-shop", [NO_RAILS]);
    const c = await company("loman.example");
    expect(await requalifyLead(db, c.id, undefined, now)).toEqual({ queued: 2, skipped: [] });
    const serviceIds = (await fitJobs()).map((j) => (j.payload as { serviceId: string }).serviceId);
    expect(serviceIds.sort()).toEqual([web, ops].sort());
    expect(await eventsOf(c.id)).toHaveLength(2);
  });

  test("re-qualify of a lead whose fit is running reports it and records the request", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await db.transaction((tx) => enqueueFit(tx, c.id, web, now, { priority: 30, expedite: false }));
    expect(await claimOne()).toHaveLength(1);
    expect(await requalifyLead(db, c.id, "web", later(1))).toEqual({
      queued: 0,
      skipped: [{ service: "web", reason: "running" }],
    });
    expect(await fitJobs()).toHaveLength(1);
    const [event] = await eventsOf(c.id);
    expect(event).toMatchObject({ kind: "requalify", serviceId: web });
    expect(event?.context).toMatchObject({ outcome: "running", score: null });
  });

  test("re-qualify without a model capability reports it and records the request", async () => {
    const web = await createService("web");
    const c = await company("loman.example");
    await putLlmSettings(db, { qualify: { provider: "ollama", model: "Bad Model!" } });
    expect(await requalifyLead(db, c.id, undefined, now)).toEqual({
      queued: 0,
      skipped: [{ service: "web", reason: "no_model" }],
    });
    expect(await fitJobs()).toHaveLength(0);
    const [event] = await eventsOf(c.id);
    expect(event).toMatchObject({ kind: "requalify", serviceId: web });
    expect(event?.context).toMatchObject({ outcome: "no_model" });
  });

  test("re-qualify of a do-not-contact lead is refused", async () => {
    await createService("web");
    const c = await company("loman.example");
    await setManualStatus(db, c.id, "do_not_contact", null, now);
    await expect(requalifyLead(db, c.id, undefined, later(1))).rejects.toThrow(
      DoNotContactPermanentError,
    );
    expect(await fitJobs()).toHaveLength(0);
  });
});

describe("requalifyService", () => {
  test("re-qualify affected leads skips manual statuses", async () => {
    const web = await createService("web");
    const passing = await company("passing.example");
    const fitOnly = await company("fit-only.example", []);
    await insertFit(fitOnly.id, web);
    await company("failing.example", []);
    const dropped = await company("dropped.example");
    await setManualStatus(db, dropped.id, "not_a_fit", "Too small", now);
    const banned = await company("banned.example");
    await setManualStatus(db, banned.id, "do_not_contact", null, now);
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

  test("re-qualify affected leads reports leads whose fit is running", async () => {
    const web = await createService("web");
    const running = await company("running.example");
    await db.transaction((tx) =>
      enqueueFit(tx, running.id, web, now, { priority: 30, expedite: false }),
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
});
