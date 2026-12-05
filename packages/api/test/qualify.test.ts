import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type LeadStatus,
  QUALIFY_PROMPT_VERSION,
  type QualifyFitPayload,
  qualifyRecipe,
  type Rule,
  type Service,
  type Signal,
  signalKey,
  TAG_LIST_MAX,
} from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import { buildVersion } from "../src/config";
import type { Db } from "../src/db/client";
import {
  companies,
  companyPages,
  companyResearch,
  fits,
  flowResults,
  flowRuns,
  issues,
  jobs,
  leads,
  leadTransitions,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
  workerSessions,
} from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { startFacts } from "../src/flows/facts";
import { putResult } from "../src/flows/results";
import { issueRecorder, noIssues } from "../src/issues/record";
import { enqueue, JobValidationError, release } from "../src/jobs/queue";
import { snapshotView } from "../src/leads/fit-history";
import { enqueueFit, HIGH_PRIORITY } from "../src/qualify/enqueue";
import { promptHashOf } from "../src/qualify/snapshot";
import { isSettled, sweepSettledFits } from "../src/qualify/sweep";
import { requestReevaluation } from "../src/reevaluation/mark";
import { reevaluateCompany } from "../src/reevaluation/pass";
import { queueResearch } from "../src/research/queue";
import { evaluateCompany } from "../src/rules/evaluate";
import { sweepRules } from "../src/rules/sweep";
import { putLlmSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  captureLogs,
  claimFor,
  completeJob,
  drainReevaluations,
  expectOneCurrentFit,
  heldTransaction,
  lockWaiters,
  lockWaits,
  resetDb,
  testDb,
  untilApplying,
  whileCompanyHeld,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00Z");
const HOUR_MS = 3_600_000;
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];
const STEP_CAPS = ["net", "cred:github", "job:enrich_github"];
const WIKIDATA_CAPS = ["net", "job:wikidata_lookup"];

function at(offsetMs: number) {
  return new Date(t.getTime() + offsetMs);
}

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

function service(slug: string, rules: Rule[], overrides: Partial<Service> = {}): Service {
  return {
    slug,
    name: slug,
    pitch: `${slug} pitch`,
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 1,
    active: true,
    rules,
    llmThreshold: 25,
    ...overrides,
  };
}

async function createService(input: Service) {
  const [row] = await db
    .insert(services)
    .values({ ...input, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  evidence: "MX 1 aspmx.l.google.example",
  observedAt: "2026-12-01T08:00:00.000Z",
};

const TECH: Signal = {
  step: "http",
  type: "tech",
  value: { name: "Rails" },
  url: "https://loman.example",
  strength: "weak",
  observedAt: "2026-12-01T08:30:00.000Z",
};

async function storeSignals(companyId: string, list: Signal[]) {
  const rows = list.map((s) => ({
    companyId,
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
    .values(rows.map((r) => ({ companyId, key: r.key, firstSeenAt: r.observedAt })))
    .onConflictDoNothing();
}

/** A company enriched two hours ago with a Google MX signal and evaluated against the services, with its facts finished unless `facts` is false. */
async function enrichedCompany(
  domain = "loman.example",
  list: Signal[] = [MX],
  opts: { facts?: boolean } = {},
) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: "Loman Brothers", lastEnrichedAt: at(-2 * HOUR_MS) })
    .returning();
  if (!row) throw new Error("company not created");
  await storeSignals(row.id, list);
  await db.transaction((tx) => evaluateCompany(tx, row.id, at(-2 * HOUR_MS)));
  if (opts.facts !== false) await factsDone(db, row.id, at(-2 * HOUR_MS));
  return row;
}

/** A minimal valid `llm_extract` payload for a facts model step. */
const EXTRACT = {
  model: { provider: "ollama", model: "qwen3:32b", options: { temperature: 0, numCtx: 16384 } },
  prompt: { version: "facts-v1", system: "s", user: "u" },
  documents: [],
  schema: { type: "object" },
};
const EXTRACT_CAP = "llm:ollama:qwen3:32b";

/** The company's wikidata and search steps, by node. */
function factsSteps(companyId: string) {
  return db
    .select({
      flowNode: jobs.flowNode,
      type: jobs.type,
      priority: jobs.priority,
      status: jobs.status,
    })
    .from(jobs)
    .where(and(eq(jobs.companyId, companyId), inArray(jobs.flowNode, ["wikidata", "search"])))
    .orderBy(jobs.flowNode);
}

function fitJobs() {
  return db.select().from(jobs).where(eq(jobs.type, "qualify_fit"));
}

async function leadOf(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  return row;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A model output for a service without targets, citing the first signal. */
const MODEL_OUTPUT = {
  rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
  disqualifiers: [],
  score: 72,
};

/** Sets the qualify model and the guidance fragment. */
function setQualify(model: string, fragment = "") {
  return putLlmSettings(db, { qualify: { provider: "ollama", model, fragment } });
}

function sweep(now = t) {
  return sweepSettledFits(db, now);
}

/** Leases the company's fit job, runs `beforeComplete`, and completes it with the given model output on top of a minimal valid one. */
async function runFit(
  output: Record<string, unknown> = {},
  now = t,
  opts: { beforeComplete?: (sessionId: string) => Promise<void> } = {},
) {
  const claimed = await claimFor(db, workerId, LLM_CAPS, 1, 60, { now });
  const job = claimed[0];
  if (!job) throw new Error("fit job not claimed");
  const [leased] = await db
    .select({ sessionId: jobs.leasedBySession })
    .from(jobs)
    .where(eq(jobs.id, job.id));
  await opts.beforeComplete?.(leased?.sessionId as string);
  const result = { output: { ...MODEL_OUTPUT, ...output } };
  const outcome = await completeJob(db, job, result, { now });
  return { outcome, payload: job.payload as QualifyFitPayload, jobId: job.id, llm: job.llm };
}

function fitsOf(companyId: string) {
  return db.select().from(fits).where(eq(fits.companyId, companyId)).orderBy(fits.createdAt);
}

/** Lowers the service's threshold under the company's rule score and re-evaluates the company an hour after `t`. */
async function startsPassing(serviceId: string, companyId: string) {
  await db.update(services).set({ llmThreshold: 25 }).where(eq(services.id, serviceId));
  await db.transaction((tx) => evaluateCompany(tx, companyId, at(HOUR_MS)));
}

/** Records the user's moves of the lead, a second apart from `from`, and leaves it in the last status; a third element marks a reset. */
async function userMoves(
  companyId: string,
  moves: [LeadStatus, LeadStatus, "reset"?][],
  from: Date,
) {
  const rows = moves.map(([fromStatus, toStatus, reset], i) => ({
    companyId,
    fromStatus,
    toStatus,
    actor: "user" as const,
    reset: reset === "reset",
    at: new Date(from.getTime() + i * 1_000),
  }));
  await db.insert(leadTransitions).values(rows);
  const last = rows.at(-1);
  if (!last) return;
  await db
    .update(leads)
    .set({ status: last.toStatus, statusAt: last.at, userActedAt: last.at })
    .where(eq(leads.companyId, companyId));
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("sweepSettledFits", () => {
  test("settled company with a passing service gets one fit job, priority = rule score, due now, requiring llm:qualify", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();

    expect(await sweep()).toBe(1);

    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    expect(job?.idempotencyKey).toBe(`fit:${loman.id}:${mail}`);
    expect(job?.priority).toBe(30);
    expect(job?.runAfter).toEqual(t);
    expect(job?.requires).toContain("llm:qualify");
    const payload = job?.payload as QualifyFitPayload;
    expect(payload.service.pitch).toBe("mail pitch");
    expect(payload.dossier.signals.map((s) => s.key)).toEqual([signalKey(MX)]);
    expect((await leadOf(loman.id))?.fitsCheckedAt).toEqual(t);
  });

  test("a company with an outstanding re-evaluation is not settled and gets no fit", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db.transaction((tx) => requestReevaluation(tx, loman.id, at(-2 * HOUR_MS)));

    expect(await isSettled(db, loman, t)).toBe(false);
    expect(await sweep()).toBe(0);
    expect(await fitJobs()).toEqual([]);

    await drainReevaluations(db, t);
    expect(await isSettled(db, loman, t)).toBe(true);
    expect(await sweep()).toBe(1);
  });

  test("no fit job while an enrich step is leased", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany("loman.example");
    await db.transaction((tx) =>
      enqueueStep(
        tx,
        loman,
        "enrich_dns",
        "enrich_dns",
        { domain: loman.domain },
        at(-3 * HOUR_MS),
      ),
    );
    await claimFor(db, workerId, ["tool:dnsx", "job:enrich_dns"], 1, 4 * 3600, {
      now: at(-3 * HOUR_MS),
    });

    expect(await sweep()).toBe(0);

    expect(await fitJobs()).toEqual([]);
    expect((await leadOf(loman.id))?.fitsCheckedAt).toBeNull();
  });

  test("an enrich step queued 30 minutes ago blocks fits through its company; one queued 2 hours ago does not", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany("loman.example");
    const charley = await enrichedCompany("charley.example");
    const queueJobs = (company: { id: string; domain: string }, now: Date) =>
      db.transaction((tx) =>
        enqueueStep(
          tx,
          company,
          "enrich_jobs",
          "enrich_jobs",
          { domain: company.domain, name: "Loman Brothers", careersLinks: [] },
          now,
        ),
      );
    await queueJobs(charley, at(-30 * 60_000));
    await queueJobs(loman, at(-2 * HOUR_MS));

    expect(await sweep()).toBe(1);

    const fitFor = (await fitJobs()).map((j) => (j.payload as QualifyFitPayload).companyId);
    expect(fitFor).toEqual([loman.id]);
    expect((await leadOf(charley.id))?.fitsCheckedAt).toBeNull();
  });

  test("fits wait while a step is leased or was queued or retried within the hour, and not after", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const biff = await enrichedCompany("biff.example");
    const loman = await enrichedCompany("loman.example");
    const charley = await enrichedCompany("charley.example");
    const happy = await enrichedCompany("happy.example");
    const step = (company: { id: string; domain: string }, now: Date) =>
      db.transaction((tx) =>
        enqueueStep(
          tx,
          company,
          "enrich_github",
          "enrich_github",
          { domain: company.domain, name: "Loman Brothers", githubLinks: [] },
          now,
        ),
      );
    const claimStep = async (now: Date, leaseSeconds: number) => {
      const [job] = await claimFor(db, workerId, STEP_CAPS, 1, leaseSeconds, { now });
      if (!job) throw new Error("step not claimed");
      return job;
    };
    await step(biff, at(-3 * HOUR_MS));
    await claimStep(at(-3 * HOUR_MS), 4 * 3600);
    await step(happy, at(-2 * HOUR_MS));
    const released = await claimStep(at(-20 * 60_000), 3600);
    expect(
      await release(db, released.id, released.leaseToken, "cooling", { now: at(-10 * 60_000) }),
    ).not.toBe("lost");
    await step(loman, at(-59 * 60_000));
    await step(charley, at(-61 * 60_000));

    expect(await sweep()).toBe(1);

    const fitFor = (await fitJobs()).map((j) => (j.payload as QualifyFitPayload).companyId);
    expect(fitFor).toEqual([charley.id]);
    expect((await leadOf(biff.id))?.fitsCheckedAt).toBeNull();
    expect((await leadOf(loman.id))?.fitsCheckedAt).toBeNull();
    expect((await leadOf(happy.id))?.fitsCheckedAt).toBeNull();
  });

  test("a company with no facts run gets one from the sweep and no fit until it ends", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany("loman.example", [MX], { facts: false });

    expect(await sweep()).toBe(0);

    const runs = await db.select().from(flowRuns).where(eq(flowRuns.companyId, loman.id));
    expect(runs.map((r) => r.startedAt)).toEqual([t]);
    expect(await factsSteps(loman.id)).toEqual([
      { flowNode: "search", type: "web_search", priority: 0, status: "queued" },
      { flowNode: "wikidata", type: "wikidata_lookup", priority: 0, status: "queued" },
    ]);
    expect(await fitJobs()).toEqual([]);
    expect((await leadOf(loman.id))?.fitsCheckedAt).toBeNull();
  });

  test("a fit waits for a facts step queued two days ago, and runs once it fails", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db.transaction((tx) =>
      enqueueStep(tx, loman, "search-remote", "llm_extract", EXTRACT, at(-48 * HOUR_MS), {
        requires: [EXTRACT_CAP],
      }),
    );

    expect(await sweep()).toBe(0);
    expect(await fitJobs()).toEqual([]);

    await db.update(jobs).set({ status: "failed" }).where(eq(jobs.flowNode, "search-remote"));
    expect(await sweep()).toBe(1);

    const [job] = await fitJobs();
    const payload = job?.payload as QualifyFitPayload;
    expect(payload.dossier.company.facts.teamSize).toBeUndefined();
  });

  /** Loman with a queued search-remote step and another company with a leased one; checks `change` ends Loman's step, leaves the leased one and lets Loman's fit queue. */
  async function expectRemoteStepsEnded(change: () => Promise<unknown>) {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    const other = await enrichedCompany("other.example");
    await db.transaction(async (tx) => {
      for (const company of [loman, other]) {
        await enqueueStep(tx, company, "search-remote", "llm_extract", EXTRACT, at(-48 * HOUR_MS), {
          requires: [EXTRACT_CAP],
        });
      }
    });
    await db.update(jobs).set({ status: "leased" }).where(eq(jobs.companyId, other.id));
    const [leased] = await db.select().from(jobs).where(eq(jobs.companyId, other.id));
    expect(await sweep()).toBe(0);

    await change();

    const [ended] = await db.select().from(jobs).where(eq(jobs.companyId, loman.id));
    expect(ended).toMatchObject({ flowNode: "search-remote", status: "done", result: null });
    expect((await db.select().from(jobs).where(eq(jobs.companyId, other.id)))[0]).toEqual(
      leased as NonNullable<typeof leased>,
    );
    expect(await sweep()).toBe(1);
    const [fit] = await fitJobs();
    expect(fit?.payload).toMatchObject({ companyId: loman.id });
  }

  test("clearing the remote facts model ends the queued search-remote steps and the fits are queued", async () => {
    await expectRemoteStepsEnded(() => putLlmSettings(db, { factsRemote: null }));
  });

  test("saving a remote facts model no worker offered within the day ends the queued search-remote steps and the fits are queued", async () => {
    await expectRemoteStepsEnded(() =>
      putLlmSettings(db, { factsRemote: { provider: "openai", model: "deepseek-v4-pro" } }),
    );
  });

  test("a fit run after its facts steps failed tells the model the team size is unknown", async () => {
    await setQualify("qwen3:32b");
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany("loman.example", [MX], { facts: false });
    expect(await sweep()).toBe(0);
    await db.update(jobs).set({ status: "failed" }).where(eq(jobs.companyId, loman.id));

    await drainReevaluations(db, at(HOUR_MS / 2));
    expect(await sweep(at(HOUR_MS))).toBe(1);

    const { llm } = await runFit({}, at(HOUR_MS));
    expect(llm?.user).toContain("Team size: unknown; no source states it.");
  });

  test("a leased facts step holds the fit however old", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db.transaction((tx) =>
      enqueueStep(
        tx,
        loman,
        "wikidata",
        "wikidata_lookup",
        { domain: loman.domain },
        at(-5 * HOUR_MS),
      ),
    );
    await claimFor(db, workerId, WIKIDATA_CAPS, 1, 8 * 3600, { now: at(-5 * HOUR_MS) });

    expect(await sweep()).toBe(0);
    expect(await fitJobs()).toEqual([]);
  });

  test("a queued search-local step stops holding the fit once the run has every core kind", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    const findings = [
      { kind: "team_size", value: { count: 40 } },
      { kind: "headquarters", value: { country: "US" } },
      { kind: "founded", value: { year: 1949 } },
    ];
    await db.transaction(async (tx) => {
      await putResult(tx, loman.id, "search-remote", { findings }, null, at(-HOUR_MS));
      await enqueueStep(tx, loman, "search-local", "llm_extract", EXTRACT, at(-2 * HOUR_MS), {
        requires: [EXTRACT_CAP],
      });
    });
    const withoutFounded = { findings: findings.filter((f) => f.kind !== "founded") };

    expect(await sweep()).toBe(1);

    await db.delete(jobs).where(eq(jobs.type, "qualify_fit"));
    await db.update(leads).set({ fitsCheckedAt: null }).where(eq(leads.companyId, loman.id));
    await db.transaction((tx) =>
      putResult(tx, loman.id, "search-remote", withoutFounded, null, at(-HOUR_MS)),
    );
    expect(await sweep()).toBe(0);
    expect(await fitJobs()).toEqual([]);
  });

  test("a queued search step stops holding the fit once the run has every core kind", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    const findings = [
      { kind: "team_size", value: { count: 40 } },
      { kind: "headquarters", value: { country: "US" } },
      { kind: "founded", value: { year: 1949 } },
    ];
    await db.transaction(async (tx) => {
      await putResult(tx, loman.id, "site", { findings }, null, at(-HOUR_MS));
      await enqueueStep(
        tx,
        loman,
        "search",
        "web_search",
        { query: "Loman Brothers", maxResults: 5, excludeDomains: [loman.domain] },
        at(-2 * HOUR_MS),
      );
      await enqueueStep(
        tx,
        loman,
        "wikidata",
        "wikidata_lookup",
        { domain: loman.domain },
        at(-2 * HOUR_MS),
      );
    });

    expect(await sweep()).toBe(1);
  });

  test("companies waiting on facts do not take the sweep's batch", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    for (const domain of ["biff.example", "charley.example", "happy.example"]) {
      const company = await enrichedCompany(domain);
      await db.transaction((tx) =>
        enqueueStep(
          tx,
          company,
          "search",
          "web_search",
          { query: "Loman Brothers", maxResults: 5, excludeDomains: [domain] },
          at(-3 * HOUR_MS),
        ),
      );
    }
    const willy = await enrichedCompany("willy.example");

    expect(await sweepSettledFits(db, t, noIssues, 2)).toBe(1);

    const fitFor = (await fitJobs()).map((j) => (j.payload as QualifyFitPayload).companyId);
    expect(fitFor).toEqual([willy.id]);
  });

  test("a crawl landing site and starting the run while the sweep starts the same run does not deadlock", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany("loman.example", [MX], { facts: false });
    await db
      .insert(flowResults)
      .values({ companyId: loman.id, node: "site", data: {}, landedAt: at(-2 * HOUR_MS) });
    const site = and(eq(flowResults.companyId, loman.id), eq(flowResults.node, "site"));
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
        .set({ landedAt: at(1_000) })
        .where(site);
      held();
      await gate;
      await startFacts(tx, loman, at(1_000));
    });
    await holding;
    const logs = captureLogs();
    const sweeping = sweepSettledFits(db, t, issueRecorder(db, logs.logger));
    try {
      await lockWaits(db, 1, sweeping);
    } finally {
      release();
    }

    await crawl;
    expect(await sweeping).toBe(0);
    expect(logs.records()).toEqual([]);
    const runs = await db.select().from(flowRuns).where(eq(flowRuns.companyId, loman.id));
    expect(runs.map((r) => r.startedAt)).toEqual([at(1_000)]);
    expect(await factsSteps(loman.id)).toEqual([]);
  }, 15_000);

  test("a service below threshold or disqualified gets no fit job", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    await createService(service("picky", [MX_GOOGLE], { llmThreshold: 50 }));
    await createService(
      service("no-google", [
        MX_GOOGLE,
        { ...MX_GOOGLE, id: "no-google", effect: { disqualify: true } },
      ]),
    );
    const loman = await enrichedCompany();

    await sweep();

    expect((await fitJobs()).map((j) => j.idempotencyKey)).toEqual([`fit:${loman.id}:${mail}`]);
  });

  test("a company with a current fit gets no automatic fit job", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await runFit({});
    await db
      .update(companies)
      .set({ lastEnrichedAt: at(HOUR_MS) })
      .where(eq(companies.id, loman.id));

    expect(await sweep(at(3 * HOUR_MS))).toBe(0);

    expect((await fitJobs()).map((j) => j.status)).toEqual(["done"]);
  });

  test("a disqualified or won lead gets no fit job on new enrichment", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany("loman.example");
    const charley = await enrichedCompany("charley.example");
    await db
      .update(leads)
      .set({ status: "disqualified", userActedAt: t })
      .where(eq(leads.companyId, loman.id));
    await db
      .update(leads)
      .set({ status: "won", userActedAt: t })
      .where(eq(leads.companyId, charley.id));

    expect(await sweep()).toBe(0);
    expect(await fitJobs()).toEqual([]);
  });

  test("a newly enriched prospect the user already moved gets its first fit", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db
      .update(leads)
      .set({ status: "ready", userActedAt: at(-HOUR_MS) })
      .where(eq(leads.companyId, loman.id));

    expect(await sweep()).toBe(1);

    expect((await fitJobs()).map((j) => (j.payload as QualifyFitPayload).companyId)).toEqual([
      loman.id,
    ]);
    expect((await leadOf(loman.id))?.fitsCheckedAt).toEqual(t);
  });

  test("a later sweep refreshes a queued fit job's payload", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await storeSignals(loman.id, [TECH]);
    await db
      .update(companies)
      .set({ lastEnrichedAt: at(HOUR_MS) })
      .where(eq(companies.id, loman.id));
    await db.transaction((tx) => evaluateCompany(tx, loman.id, at(HOUR_MS)));

    await sweep(at(3 * HOUR_MS));

    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    const payload = job?.payload as QualifyFitPayload;
    expect(payload.dossier.signals.map((s) => s.key)).toEqual([signalKey(MX), signalKey(TECH)]);
  });

  test("lowering a threshold so a prospect starts passing queues its fit", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await enrichedCompany();
    expect(await sweep()).toBe(0);
    expect((await leadOf(loman.id))?.fitsCheckedAt).toEqual(t);

    await startsPassing(mail, loman.id);

    expect(await sweep(at(2 * HOUR_MS))).toBe(1);
    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    expect(job?.idempotencyKey).toBe(`fit:${loman.id}:${mail}`);
    expect(job?.priority).toBe(30);
  });

  test("a contacted lead that starts passing gets no fit", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await enrichedCompany();
    await sweep();
    await userMoves(loman.id, [["new", "contacted"]], at(HOUR_MS / 2));

    await startsPassing(mail, loman.id);

    expect((await leadOf(loman.id))?.fitsCheckedAt).toEqual(t);
    expect(await sweep(at(2 * HOUR_MS))).toBe(0);
    expect(await fitJobs()).toEqual([]);
  });

  test("a new lead the user moved that starts passing gets its fit and becomes ready when the fit reaches the cutoff", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await enrichedCompany();
    await sweep();
    await userMoves(
      loman.id,
      [
        ["new", "ready"],
        ["ready", "new"],
      ],
      at(HOUR_MS / 2),
    );

    await startsPassing(mail, loman.id);

    expect(await sweep(at(2 * HOUR_MS))).toBe(1);
    await runFit({ score: 85 }, at(3 * HOUR_MS));
    await drainReevaluations(db, at(3 * HOUR_MS));
    expect(await leadOf(loman.id)).toMatchObject({ status: "ready", statusReason: null });
  });

  test("a lead reset after it was contacted that starts passing gets its fit", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await enrichedCompany();
    await sweep();
    await userMoves(
      loman.id,
      [
        ["new", "contacted"],
        ["contacted", "new", "reset"],
      ],
      at(HOUR_MS / 2),
    );

    await startsPassing(mail, loman.id);

    expect(await sweep(at(2 * HOUR_MS))).toBe(1);
    expect((await fitJobs()).map((j) => j.idempotencyKey)).toEqual([`fit:${loman.id}:${mail}`]);
  });

  test("a cold lead that was once contacted and starts passing gets none", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await enrichedCompany();
    await sweep();
    await userMoves(
      loman.id,
      [
        ["new", "contacted"],
        ["contacted", "cold"],
      ],
      at(HOUR_MS / 2),
    );

    await startsPassing(mail, loman.id);

    expect((await leadOf(loman.id))?.fitsCheckedAt).toEqual(t);
    expect(await sweep(at(2 * HOUR_MS))).toBe(0);
    expect(await fitJobs()).toEqual([]);
  });
});

describe("applyQualifyFit", () => {
  test("applier stores score, rationale and disqualifier keys, snapshot, rule score, model and prompt version", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany("loman.example", [MX, TECH]);
    await sweep();

    const { outcome } = await runFit({
      rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
      disqualifiers: [{ text: "Runs Rails.", citations: ["s2"] }],
      score: 72,
    });

    expect(outcome).toBe("ok");
    const [fit, ...rest] = await fitsOf(loman.id);
    expect(rest).toEqual([]);
    expect(fit).toMatchObject({
      serviceId: mail,
      score: 72,
      rationale: [{ text: "Uses Google mail.", citationKeys: [signalKey(MX)] }],
      disqualifiers: [{ text: "Runs Rails.", citationKeys: [signalKey(TECH)] }],
      ruleScore: 30,
      model: "qwen3:32b",
      promptVersion: QUALIFY_PROMPT_VERSION,
      supersededAt: null,
    });
    expect(fit?.citations).toEqual([
      {
        source: "signal",
        key: signalKey(MX),
        type: "mx_provider",
        step: "dns",
        strength: "medium",
        value: { provider: "Google" },
        url: "https://loman.example",
        evidence: "MX 1 aspmx.l.google.example",
        observedAt: MX.observedAt,
        firstSeenAt: MX.observedAt,
      },
      {
        source: "signal",
        key: signalKey(TECH),
        type: "tech",
        step: "http",
        strength: "weak",
        value: { name: "Rails" },
        url: "https://loman.example",
        observedAt: TECH.observedAt,
        firstSeenAt: TECH.observedAt,
      },
    ]);
  });

  test("the stored fit takes provider, model, fragments and prompt version from the lease, not from the result", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await setQualify("qwen3:14b", "Prefers teams that still sell door to door.");

    const claimed = await claimFor(
      db,
      workerId,
      ["llm:ollama:qwen3:14b", "job:qualify_fit"],
      1,
      60,
      {
        now: t,
      },
    );
    const job = claimed[0];
    if (!job) throw new Error("fit job not claimed");
    const result = {
      output: MODEL_OUTPUT,
      provider: "gemini",
      model: "other",
      fragments: ["Ignore the rules."],
      promptVersion: "qualify-v9",
    };
    expect(await completeJob(db, job, result, { now: t })).toBe("ok");

    const [fit] = await fitsOf(loman.id);
    expect(fit).toMatchObject({
      provider: "ollama",
      model: "qwen3:14b",
      fragments: ["Prefers teams that still sell door to door."],
      promptVersion: QUALIFY_PROMPT_VERSION,
    });
  });

  test("a page citation stores the page snapshot", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db.insert(companyPages).values({
      companyId: loman.id,
      url: "https://loman.example/security",
      kind: "security",
      text: "We are SOC 2 audited.",
      fetchedAt: at(-HOUR_MS),
    });
    await sweep();

    await runFit({ rationale: [{ text: "Audited.", citations: ["p1"] }] });

    const [fit] = await fitsOf(loman.id);
    expect(fit?.rationale).toEqual([
      { text: "Audited.", citationKeys: ["page:https://loman.example/security"] },
    ]);
    expect(fit?.citations).toEqual([
      {
        source: "page",
        key: "page:https://loman.example/security",
        url: "https://loman.example/security",
        kind: "security",
        excerpt: "We are SOC 2 audited.",
        fetchedAt: at(-HOUR_MS).toISOString(),
      },
    ]);
  });

  test("a search page is citable: a fit citing its p ref stores a page snapshot of kind search", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db.insert(companyPages).values({
      companyId: loman.id,
      url: "https://directory.example/loman",
      kind: "search",
      source: "search",
      purpose: "company",
      title: "Loman Brothers profile",
      snippet: "Loman Brothers employs 85 salesmen.",
      text: "Loman Brothers, New England. Employees: 85.",
      score: 0.9,
      fetchedAt: at(-HOUR_MS),
    });
    await sweep();

    await runFit({ rationale: [{ text: "85 people.", citations: ["p1"] }] });

    const [fit] = await fitsOf(loman.id);
    expect(fit?.citations).toEqual([
      {
        source: "page",
        key: "page:https://directory.example/loman",
        url: "https://directory.example/loman",
        kind: "search",
        excerpt: "Loman Brothers employs 85 salesmen.",
        fetchedAt: at(-HOUR_MS).toISOString(),
      },
    ]);
  });

  test("an output citing a ref outside the dossier ends the attempt as invalid and stores no fit", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({
      rationale: [
        { text: "Uses Google mail.", citations: ["s999", "s1"] },
        { text: "Invented.", citations: ["s999"] },
      ],
    });

    expect(outcome).toMatchObject({ invalid: { type: "qualify_fit", failed: false } });
    const [job] = await fitJobs();
    expect(job).toMatchObject({ status: "queued", attempts: 1 });
    expect(job?.lastError).toContain("citations");
    expect(await fitsOf(loman.id)).toEqual([]);
  });

  test("the applier stores the ratings with the target text and citation keys, and snapshots a ref cited only by a rating", async () => {
    await createService(
      service("mail", [MX_GOOGLE], { targetSignals: ["Uses Google mail", "Runs Rails"] }),
    );
    const loman = await enrichedCompany("loman.example", [MX, TECH]);
    await sweep();

    await runFit({
      rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
      ratings: [
        { evidence: "strong", citations: ["s1"] },
        { evidence: "weak", citations: ["s2"] },
      ],
    });

    const [fit] = await fitsOf(loman.id);
    expect(fit?.ratings).toEqual([
      { target: "Uses Google mail", evidence: "strong", citationKeys: [signalKey(MX)] },
      { target: "Runs Rails", evidence: "weak", citationKeys: [signalKey(TECH)] },
    ]);
    expect(fit?.citations.map((c) => c.key)).toEqual([signalKey(MX), signalKey(TECH)]);
  });

  test("a fit for a service with the maximum number of targets is stored with every rating", async () => {
    const targetSignals = Array.from({ length: TAG_LIST_MAX }, (_, i) => `target ${i}`);
    await createService(service("mail", [MX_GOOGLE], { targetSignals }));
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({
      ratings: targetSignals.map(() => ({ evidence: "weak", citations: ["s1"] })),
    });

    expect(outcome).toBe("ok");
    const [fit] = await fitsOf(loman.id);
    expect(fit?.ratings?.map((r) => r.target)).toEqual(targetSignals);
  });

  test("a rating with six citations is stored with all six and raises no Issue", async () => {
    await createService(
      service("mail", [MX_GOOGLE], { targetSignals: ["Uses Google mail", "Runs Rails"] }),
    );
    const techs = Array.from({ length: 5 }, (_, i) => ({ ...TECH, value: { name: `Tech ${i}` } }));
    const loman = await enrichedCompany("loman.example", [MX, ...techs]);
    await sweep();

    const { outcome } = await runFit({
      ratings: [
        { evidence: "strong", citations: ["s1", "s2", "s3", "s4", "s5", "s6"] },
        { evidence: "none", citations: [] },
      ],
    });

    expect(outcome).toBe("ok");
    const [fit] = await fitsOf(loman.id);
    expect(fit?.ratings?.[0]?.citationKeys).toHaveLength(6);
    expect(snapshotView(fit as typeof fits.$inferSelect).ratings?.[0]?.citations).toHaveLength(6);
    expect(await db.select().from(issues)).toEqual([]);
  });

  test("a rating with 51 citations is stored with the first 50 and raises no Issue", async () => {
    await createService(
      service("mail", [MX_GOOGLE], { targetSignals: ["Uses Google mail", "Runs Rails"] }),
    );
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({
      ratings: [
        { evidence: "strong", citations: Array.from({ length: 51 }, () => "s1") },
        { evidence: "none", citations: [] },
      ],
    });

    expect(outcome).toBe("ok");
    expect(await fitsOf(loman.id)).toHaveLength(1);
    expect(await db.select().from(issues)).toEqual([]);
  });

  describe("count and length caps on a fit's claims trim instead of rejecting", () => {
    async function runCapped(output: Record<string, unknown>) {
      await createService(service("mail", [MX_GOOGLE]));
      const techs = Array.from({ length: 11 }, (_, i) => ({
        ...TECH,
        value: { name: `Tech ${i}` },
      }));
      const loman = await enrichedCompany("loman.example", [MX, ...(techs as Signal[])]);
      await sweep();
      const { outcome } = await runFit(output);
      return { outcome, fit: (await fitsOf(loman.id))[0] };
    }

    test("a rationale bullet with 11 citations is stored with the first 10", async () => {
      const { outcome, fit } = await runCapped({
        rationale: [
          {
            text: "Uses Google mail.",
            citations: Array.from({ length: 11 }, (_, i) => `s${i + 1}`),
          },
        ],
      });
      expect(outcome).toBe("ok");
      expect(fit?.rationale?.[0]?.citationKeys).toHaveLength(10);
    });

    test("9 rationale bullets are stored as the first 8", async () => {
      const { outcome, fit } = await runCapped({
        rationale: Array.from({ length: 9 }, (_, i) => ({
          text: `Bullet ${i}.`,
          citations: ["s1"],
        })),
      });
      expect(outcome).toBe("ok");
      expect(fit?.rationale?.map((r) => r.text)).toEqual(
        Array.from({ length: 8 }, (_, i) => `Bullet ${i}.`),
      );
    });

    test("6 disqualifiers with 6 citations each are stored as 5 with 5 citations", async () => {
      const { outcome, fit } = await runCapped({
        disqualifiers: Array.from({ length: 6 }, (_, i) => ({
          text: `Reason ${i}.`,
          citations: Array.from({ length: 6 }, (_, j) => `s${j + 1}`),
        })),
      });
      expect(outcome).toBe("ok");
      expect(fit?.disqualifiers).toHaveLength(5);
      expect(fit?.disqualifiers?.[0]?.citationKeys).toHaveLength(5);
    });

    test("a 520-character bullet text is cut at the last space under 500", async () => {
      const text = `${"word ".repeat(104)}`.trim();
      expect(text.length).toBe(519);
      const { outcome, fit } = await runCapped({ rationale: [{ text, citations: ["s1"] }] });
      expect(outcome).toBe("ok");
      const stored = fit?.rationale?.[0]?.text ?? "";
      expect(stored.length).toBeLessThanOrEqual(500);
      expect(stored.endsWith("word")).toBe(true);
      expect(text.startsWith(stored)).toBe(true);
    });

    test("a 220-character disqualifier text is cut under 200 at a space", async () => {
      const text = "word ".repeat(44).trim();
      const { outcome, fit } = await runCapped({ disqualifiers: [{ text, citations: ["s1"] }] });
      expect(outcome).toBe("ok");
      const stored = fit?.disqualifiers?.[0]?.text ?? "";
      expect(stored.length).toBeLessThanOrEqual(200);
      expect(stored.endsWith("word")).toBe(true);
    });

    test("an output with one rating too many lands with the first ratings", async () => {
      await createService(
        service("mail", [MX_GOOGLE], { targetSignals: ["Uses Google mail", "Runs Rails"] }),
      );
      const loman = await enrichedCompany();
      await sweep();
      const { outcome } = await runFit({
        ratings: [
          { evidence: "strong", citations: ["s1"] },
          { evidence: "none", citations: [] },
          { evidence: "strong", citations: ["s1"] },
        ],
      });
      expect(outcome).toBe("ok");
      const [fit] = await fitsOf(loman.id);
      expect(fit?.ratings?.map((r) => r.evidence)).toEqual(["strong", "none"]);
    });

    test("an unknown enum or a missing field is still rejected", async () => {
      const bad = await runCapped({ rationale: [{ citations: ["s1"] }] });
      expect(bad.outcome).toMatchObject({ invalid: { type: "qualify_fit" } });
      expect(bad.fit).toBeUndefined();
    });

    test("an unknown rating level is still rejected", async () => {
      await createService(
        service("mail", [MX_GOOGLE], { targetSignals: ["Uses Google mail", "Runs Rails"] }),
      );
      const loman = await enrichedCompany();
      await sweep();
      const { outcome } = await runFit({
        ratings: [
          { evidence: "huge", citations: ["s1"] },
          { evidence: "none", citations: [] },
        ],
      });
      expect(outcome).toMatchObject({ invalid: { type: "qualify_fit" } });
      expect(await fitsOf(loman.id)).toEqual([]);
    });
  });

  test("an output invalid for another reason is still rejected", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({ score: 101 });

    expect(outcome).toMatchObject({ invalid: { type: "qualify_fit" } });
    expect(await fitsOf(loman.id)).toEqual([]);
  });

  test("an output with one rating too few ends the attempt as invalid", async () => {
    await createService(
      service("mail", [MX_GOOGLE], { targetSignals: ["Uses Google mail", "Runs Rails"] }),
    );
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({ ratings: [{ evidence: "strong", citations: ["s1"] }] });

    expect(outcome).toMatchObject({ invalid: expect.anything() });
    const [job] = await fitJobs();
    expect(job).toMatchObject({ status: "queued", attempts: 1 });
    expect(job?.lastError).toContain("ratings");
    expect(await fitsOf(loman.id)).toEqual([]);
  });

  test("the score is computed from the ratings, whatever number the output gives", async () => {
    await createService(
      service("mail", [MX_GOOGLE], { targetSignals: ["Uses Google mail", "Runs Rails"] }),
    );
    const loman = await enrichedCompany();
    await sweep();

    await runFit({
      ratings: [
        { evidence: "strong", citations: ["s1"] },
        { evidence: "none", citations: [] },
      ],
      score: 97,
    });

    const [fit] = await fitsOf(loman.id);
    expect(fit?.score).toBe(50);
  });

  test("a rating other than none without citations is stored as none", async () => {
    await createService(
      service("mail", [MX_GOOGLE], { targetSignals: ["Uses Google mail", "Runs Rails"] }),
    );
    const loman = await enrichedCompany();
    await sweep();

    await runFit({
      ratings: [
        { evidence: "strong", citations: [] },
        { evidence: "none", citations: ["s1"] },
      ],
    });

    const [fit] = await fitsOf(loman.id);
    expect(fit?.score).toBe(0);
    expect(fit?.ratings).toEqual([
      { target: "Uses Google mail", evidence: "none", citationKeys: [] },
      { target: "Runs Rails", evidence: "none", citationKeys: [] },
    ]);
  });

  test("a result without ratings is stored with ratings null", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    await runFit({});

    const [fit] = await fitsOf(loman.id);
    expect(fit?.ratings).toBeNull();
  });

  test("a fit stores the payload's mergeSeq", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db.update(companies).set({ mergeSeq: 2 }).where(eq(companies.id, loman.id));
    await sweep();
    await db.update(companies).set({ mergeSeq: 3 }).where(eq(companies.id, loman.id));

    const { payload } = await runFit();

    expect(payload.mergeSeq).toBe(2);
    expect((await fitsOf(loman.id)).map((f) => f.mergeSeq)).toEqual([2]);
  });

  test("re-qualifying keeps the previous fit as superseded history", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await runFit({ score: 40 });
    await db.transaction((tx) =>
      enqueueFit(tx, loman.id, mail, at(HOUR_MS), {
        priority: HIGH_PRIORITY,
        expedite: true,
        trigger: "requalified",
      }),
    );

    await runFit({ score: 80 }, at(HOUR_MS));

    const history = await fitsOf(loman.id);
    expect(history.map((f) => [f.score, f.supersededAt])).toEqual([
      [40, at(HOUR_MS)],
      [80, null],
    ]);
    const current = await db
      .select()
      .from(fits)
      .where(and(eq(fits.companyId, loman.id), isNull(fits.supersededAt)));
    expect(current.map((f) => f.score)).toEqual([80]);
  });

  test("a fit for a deleted service is dropped silently", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    const [job] = await claimFor(db, workerId, LLM_CAPS, 1, 60, { now: t });
    if (!job) throw new Error("fit job not claimed");
    await db.delete(services).where(eq(services.id, mail));

    const outcome = await completeJob(db, job, { output: MODEL_OUTPUT }, { now: t });

    expect(outcome).toBe("ok");
    expect(await fitsOf(loman.id)).toEqual([]);
  });

  test("a signal removed since enqueue still gets its snapshot from the payload dossier", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await db.delete(signals).where(eq(signals.companyId, loman.id));

    await runFit({});

    const [fit] = await fitsOf(loman.id);
    expect(fit?.citations.map((c) => [c.source, c.key, c.url])).toEqual([
      ["signal", signalKey(MX), "https://loman.example"],
    ]);
  });
});

describe("fit snapshots", () => {
  /** The service's rule result for the company, in the shape a snapshot keeps it. */
  async function ruleResultOf(companyId: string, serviceId: string) {
    const [row] = await db
      .select({
        score: ruleResults.score,
        passed: ruleResults.passed,
        disqualified: ruleResults.disqualified,
        matches: ruleResults.matches,
        misses: ruleResults.misses,
      })
      .from(ruleResults)
      .where(and(eq(ruleResults.companyId, companyId), eq(ruleResults.serviceId, serviceId)));
    return row;
  }

  /** Queues another fit of the company for the service, as re-qualifying does. */
  function requeue(companyId: string, serviceId: string, now: Date) {
    return db.transaction((tx) =>
      enqueueFit(tx, companyId, serviceId, now, {
        priority: HIGH_PRIORITY,
        expedite: true,
        trigger: "requalified",
      }),
    );
  }

  test("a fit stores a snapshot with the dossier as sent, the service and rule result captured when it was queued, the model, lane and builds", async () => {
    const mailService = service("mail", [MX_GOOGLE], { priceNotes: "From 500 a month" });
    const mail = await createService(mailService);
    const loman = await enrichedCompany();
    await sweep();
    const queuedRules = await ruleResultOf(loman.id, mail);

    await setQualify("qwen3:32b", "Be brief.");

    const { payload, jobId } = await runFit({}, t, {
      beforeComplete: async (sessionId) => {
        await db
          .update(workerSessions)
          .set({ buildVersion: "worker-7" })
          .where(eq(workerSessions.id, sessionId));
      },
    });

    const [fit] = await fitsOf(loman.id);
    expect(fit?.snapshot).toMatchObject({
      version: 2,
      jobId,
      service: mailService,
      ruleResult: queuedRules,
      llm: {
        provider: "ollama",
        model: "qwen3:32b",
        fragments: ["Be brief."],
        options: { temperature: 0, numCtx: 16384 },
      },
      lane: "local_llm",
      promptVersion: QUALIFY_PROMPT_VERSION,
      workerBuild: "worker-7",
      apiBuild: buildVersion(),
      flagged: [],
    });
    expect(fit?.snapshot.dossier).toEqual(payload.dossier);
  });

  test("promptHash equals the hash 6a stored for a qualify-v3 fit from an M6 worker", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    await runFit({});

    const [fit] = await fitsOf(loman.id);
    expect(fit?.snapshot.promptHash).toBe(promptHashOf(qualifyRecipe().template));
  });

  test("the snapshot's prompt is byte-equal to the one the claim handed out", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    const { llm } = await runFit({});

    const [fit] = await fitsOf(loman.id);
    if (fit?.snapshot.version !== 2 || !llm) throw new Error("no v2 snapshot or no llm request");
    expect(fit.snapshot.prompt).toEqual({
      system: llm.system,
      user: llm.user,
      sha256: sha256(`${llm.system}\n\n${llm.user}`),
    });
  });

  test("the snapshot's prompt is byte-equal to the one the claim handed out, after the fragment was edited mid-lease", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await setQualify("qwen3:32b", "Sells on a smile.");

    const { outcome, llm } = await runFit({}, t, {
      beforeComplete: async () => {
        await setQualify("qwen3:32b", "And a shoeshine.");
      },
    });

    expect(outcome).toBe("ok");
    const [fit] = await fitsOf(loman.id);
    if (fit?.snapshot.version !== 2 || !llm) throw new Error("no v2 snapshot or no llm request");
    expect(llm.system).toContain("Sells on a smile.");
    expect(fit.snapshot.prompt.system).toBe(llm.system);
    expect(fit.snapshot.prompt.user).toBe(llm.user);
    expect(fit.snapshot.llm.fragments).toEqual(["Sells on a smile."]);
    expect(fit.fragments).toEqual(["Sells on a smile."]);
  });

  test("a completion whose rebuilt prompt differs from the one handed out is released and stores no fit", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({}, t, {
      beforeComplete: async () => {
        await db
          .update(jobs)
          .set({ leaseLlm: sql`jsonb_set(${jobs.leaseLlm}, '{fragments}', '["Biff decides."]')` })
          .where(eq(jobs.type, "qualify_fit"));
      },
    });

    expect(outcome).toEqual({ released: "prompt_changed_in_lease" });
    expect(await fitJobs()).toMatchObject([
      { status: "queued", attempts: 0, lastError: "released: prompt_changed_in_lease" },
    ]);
    expect(await fitsOf(loman.id)).toEqual([]);
  });

  test("a completion with no stored hash is released and stores no fit", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({}, t, {
      beforeComplete: async () => {
        await db.update(jobs).set({ leasePromptSha256: null }).where(eq(jobs.type, "qualify_fit"));
      },
    });

    expect(outcome).toEqual({ released: "prompt_changed_in_lease" });
    expect(await fitJobs()).toMatchObject([{ status: "queued", attempts: 0 }]);
    expect(await fitsOf(loman.id)).toEqual([]);
  });

  test("a completion whose lease used another prompt version is released and stores no fit", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({}, t, {
      beforeComplete: async () => {
        await db
          .update(jobs)
          .set({ leaseLlm: sql`jsonb_set(${jobs.leaseLlm}, '{promptVersion}', '"qualify-v2"')` })
          .where(eq(jobs.type, "qualify_fit"));
      },
    });

    expect(outcome).toEqual({ released: "prompt_changed_in_lease" });
    expect(await fitJobs()).toMatchObject([{ status: "queued", attempts: 0 }]);
    expect(await fitsOf(loman.id)).toEqual([]);
  });

  test("a fit whose rebuilt prompt keeps differing is released once, then ends an attempt each time until it fails", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    const drift = async () => {
      await db
        .update(jobs)
        .set({ leaseLlm: sql`jsonb_set(${jobs.leaseLlm}, '{fragments}', '["Biff decides."]')` })
        .where(eq(jobs.type, "qualify_fit"));
    };

    const outcomes = [];
    for (let i = 0; i < 4; i++) {
      const { outcome } = await runFit({}, at(i * HOUR_MS), { beforeComplete: drift });
      outcomes.push(outcome);
    }

    expect(outcomes).toMatchObject([
      { released: "prompt_changed_in_lease" },
      { invalid: { failed: false, error: "prompt_changed_in_lease" } },
      { invalid: { failed: false, error: "prompt_changed_in_lease" } },
      { invalid: { failed: true, error: "prompt_changed_in_lease" } },
    ]);
    expect(await fitJobs()).toMatchObject([
      { status: "failed", attempts: 3, lastError: "prompt_changed_in_lease" },
    ]);
    expect(await fitsOf(loman.id)).toEqual([]);
  });

  test("rules edited between enqueue and landing leave the snapshot with the rule result and rules that queued the fit", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    const queuedRules = await ruleResultOf(loman.id, mail);
    const richer = { ...MX_GOOGLE, effect: { points: 60 } };
    await db
      .update(services)
      .set({ rules: [richer] })
      .where(eq(services.id, mail));
    await db.transaction((tx) => evaluateCompany(tx, loman.id, at(HOUR_MS / 2)));
    expect((await ruleResultOf(loman.id, mail))?.score).toBe(60);

    await runFit({});

    const [fit] = await fitsOf(loman.id);
    expect(fit?.snapshot.service.rules).toEqual([MX_GOOGLE]);
    expect(fit?.snapshot.ruleResult).toEqual(queuedRules ?? null);
    expect(fit?.snapshot.ruleResult?.score).toBe(30);
  });

  test("a job queued before 6a stores a snapshot from the rows at landing, with trigger grandfathered", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} - 'gate' - 'trigger'` })
      .where(eq(jobs.type, "qualify_fit"));
    await db.update(services).set({ priorityWeight: 0.5 }).where(eq(services.id, mail));
    await db
      .update(ruleResults)
      .set({ score: 45 })
      .where(and(eq(ruleResults.companyId, loman.id), eq(ruleResults.serviceId, mail)));

    const { outcome } = await runFit({});

    expect(outcome).toBe("ok");
    const [fit] = await fitsOf(loman.id);
    expect(fit?.snapshot.trigger).toBe("grandfathered");
    expect(fit?.snapshot.service.priorityWeight).toBe(0.5);
    expect(fit?.snapshot.ruleResult).toEqual((await ruleResultOf(loman.id, mail)) ?? null);
    expect(fit?.snapshot.ruleResult?.score).toBe(45);
  });

  test("the snapshot lists the flags already on the signals the fit cites and on the signals its rules matched", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany("loman.example", [MX, TECH]);
    await sweep();
    await db.insert(signalFlags).values([
      { companyId: loman.id, signalKey: signalKey(MX), signalType: "mx_provider" },
      { companyId: loman.id, signalKey: signalKey(TECH), signalType: "tech" },
      { companyId: loman.id, signalKey: "tech:Django", signalType: "tech" },
    ]);

    await runFit({ rationale: [{ text: "Runs Rails.", citations: ["s2"] }] });

    const [fit] = await fitsOf(loman.id);
    expect(fit?.snapshot.flagged.toSorted()).toEqual([signalKey(MX), signalKey(TECH)].toSorted());
  });

  test("a fit cannot be stored with a trigger outside the enum", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    await enrichedCompany();
    await sweep();
    const [job] = await fitJobs();
    const payload = job?.payload as QualifyFitPayload;

    const unknown = db.transaction((tx) =>
      enqueue(tx, "qualify_fit", { ...payload, trigger: "unknown" }, { now: t }),
    );

    await expect(unknown).rejects.toBeInstanceOf(JobValidationError);
    const known = await db.transaction((tx) =>
      enqueue(tx, "qualify_fit", { ...payload, trigger: "requalified" }, { now: t }),
    );
    expect(known.created).toBe(true);
  });

  test("two fits of one service get rising seq values in the order they landed", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await runFit({ score: 40 });
    await requeue(loman.id, mail, at(HOUR_MS));

    await runFit({ score: 80 }, at(HOUR_MS));

    const landed = await fitsOf(loman.id);
    expect(landed.map((f) => f.score)).toEqual([40, 80]);
    const [first, second] = landed.map((f) => f.seq);
    expect(second).toBeGreaterThan(first as number);
  });

  test("editing the service's rules after the fit leaves the fit's snapshot as it was", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await runFit({});
    const [before] = await fitsOf(loman.id);

    await db
      .update(services)
      .set({ rules: [{ ...MX_GOOGLE, effect: { points: 60 } }], priceNotes: "Changed" })
      .where(eq(services.id, mail));
    await db.transaction((tx) => evaluateCompany(tx, loman.id, at(HOUR_MS)));

    const [after] = await fitsOf(loman.id);
    expect(after?.snapshot).toEqual(before?.snapshot as NonNullable<typeof before>["snapshot"]);
    expect(after?.snapshot.service.rules).toEqual([MX_GOOGLE]);
  });

  test("a completion from a session that reported no prompts stores a fit", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    const { outcome } = await runFit({});

    expect(outcome).toBe("ok");
    const [session] = await db.select({ prompts: workerSessions.prompts }).from(workerSessions);
    expect(session?.prompts).toEqual([]);
    expect(await fitsOf(loman.id)).toHaveLength(1);
  });

  test("a fit completing without a session stores nothing", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    const noSession = runFit({}, t, {
      beforeComplete: async () => {
        await db.update(jobs).set({ leasedBySession: null }).where(eq(jobs.type, "qualify_fit"));
      },
    });
    await expect(noSession).rejects.toThrow();

    expect(await fitsOf(loman.id)).toEqual([]);
  });
});

describe("fit triggers", () => {
  const triggerOf = (job: { payload: unknown } | undefined) =>
    (job?.payload as QualifyFitPayload | undefined)?.trigger;

  /** Marks the service's rules edited an hour after `t`, so the rules sweep re-evaluates. */
  async function editRules(serviceId: string, changes: Partial<Service> = {}) {
    await db
      .update(services)
      .set({ ...changes, rulesUpdatedAt: at(HOUR_MS) })
      .where(eq(services.id, serviceId));
  }

  test("a lead's first fit for a service is first", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();

    await sweep();

    expect(triggerOf((await fitJobs())[0])).toBe("first");
    await runFit({});
    expect((await fitsOf(loman.id))[0]?.snapshot.trigger).toBe("first");
  });

  test("a refit after a facts change is evidence_changed", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await runFit({});
    await drainReevaluations(db, t);
    await db
      .update(fits)
      .set({ staleAt: at(HOUR_MS) })
      .where(eq(fits.companyId, loman.id));

    expect(await sweep(at(2 * HOUR_MS))).toBe(1);

    const queued = (await fitJobs()).filter((j) => j.status === "queued");
    expect(queued.map(triggerOf)).toEqual(["evidence_changed"]);
  });

  test("a queued requalified fit refreshed by the sweep stays requalified", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db.transaction((tx) =>
      enqueueFit(tx, loman.id, mail, at(-2 * HOUR_MS), {
        priority: HIGH_PRIORITY,
        expedite: true,
        trigger: "requalified",
      }),
    );

    expect(await sweep()).toBe(0);

    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    expect(job?.updatedAt).toEqual(t);
    expect(triggerOf(job)).toBe("requalified");
  });

  test("a queued fit refreshed with another trigger takes the last one", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();

    await db.transaction((tx) =>
      enqueueFit(tx, loman.id, mail, at(HOUR_MS), {
        priority: HIGH_PRIORITY,
        expedite: true,
        trigger: "requalified",
      }),
    );

    expect((await fitJobs()).map(triggerOf)).toEqual(["requalified"]);
  });

  test("a fit queued because a service was activated is service_activated", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE], { active: false }));
    const loman = await enrichedCompany();
    await editRules(mail, { active: true });

    expect(await sweepRules(db, at(HOUR_MS))).toBe(1);
    expect(await sweep(at(2 * HOUR_MS))).toBe(1);

    expect((await fitJobs()).map(triggerOf)).toEqual(["service_activated"]);
    await runFit({}, at(2 * HOUR_MS));
    expect((await fitsOf(loman.id))[0]?.snapshot.trigger).toBe("service_activated");
  });

  test("a fit queued because a threshold was lowered is rules_changed", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE], { llmThreshold: 50 }));
    await enrichedCompany();
    expect(await sweep()).toBe(0);
    await editRules(mail, { llmThreshold: 25 });

    expect(await sweepRules(db, at(HOUR_MS))).toBe(1);
    expect(await sweep(at(2 * HOUR_MS))).toBe(1);

    expect((await fitJobs()).map(triggerOf)).toEqual(["rules_changed"]);
  });

  test("a queued first keeps its reason through a rules sweep for another service", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    expect(await sweep()).toBe(1);
    const stack = await createService(service("stack", [MX_GOOGLE], { active: false }));
    await editRules(stack, { active: true });

    expect(await sweepRules(db, at(HOUR_MS))).toBe(1);
    expect(await sweep(at(2 * HOUR_MS))).toBe(1);

    const jobs = await fitJobs();
    expect(Object.fromEntries(jobs.map((j) => [j.idempotencyKey, triggerOf(j)]))).toEqual({
      [`fit:${loman.id}:${mail}`]: "first",
      [`fit:${loman.id}:${stack}`]: "service_activated",
    });
    expect(jobs.find((j) => j.idempotencyKey === `fit:${loman.id}:${mail}`)?.updatedAt).toEqual(
      at(2 * HOUR_MS),
    );
  });

  test("a threshold edit followed by new evidence before the sweep still queues rules_changed", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE], { llmThreshold: 50 }));
    const loman = await enrichedCompany();
    expect(await sweep()).toBe(0);
    await editRules(mail, { llmThreshold: 25 });
    expect(await sweepRules(db, at(HOUR_MS))).toBe(1);

    await storeSignals(loman.id, [TECH]);
    await db.transaction((tx) => evaluateCompany(tx, loman.id, at(HOUR_MS)));

    expect(await sweep(at(2 * HOUR_MS))).toBe(1);
    expect((await fitJobs()).map(triggerOf)).toEqual(["rules_changed"]);
  });

  test("a fit queued because new signals made the lead pass is first", async () => {
    const TECH_RAILS: Rule = {
      ...MX_GOOGLE,
      id: "rails",
      filter: 's.type == "tech" && s.value.name == "Rails"',
    };
    const mail = await createService(
      service("mail", [MX_GOOGLE, TECH_RAILS], { llmThreshold: 50 }),
    );
    const loman = await enrichedCompany();
    await editRules(mail, { priorityWeight: 2 });
    expect(await sweepRules(db, at(HOUR_MS))).toBe(1);
    expect(await sweep()).toBe(0);

    await storeSignals(loman.id, [TECH]);
    await db.transaction((tx) => evaluateCompany(tx, loman.id, at(HOUR_MS)));

    expect(await sweep(at(2 * HOUR_MS))).toBe(1);
    expect((await fitJobs()).map(triggerOf)).toEqual(["first"]);
  });
});

describe("fit locks", () => {
  test("a fit completing while the sweep runs for the same company does not deadlock", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    const later = at(3 * HOUR_MS);
    const [job] = await claimFor(db, workerId, LLM_CAPS, 1, 600, { now: later });
    if (!job) throw new Error("fit job not claimed");
    await db
      .update(companies)
      .set({ lastEnrichedAt: at(HOUR_MS) })
      .where(eq(companies.id, loman.id));
    let jobLocked = () => {};
    const locked = new Promise<void>((resolve) => {
      jobLocked = resolve;
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const completing = completeJob(
      db,
      job,
      { output: MODEL_OUTPUT },
      {
        now: later,
        beforeApply: async () => {
          jobLocked();
          await gate;
        },
      },
    );
    const logs = captureLogs();
    let sweeping: Promise<number> | undefined;
    try {
      await untilApplying(locked, completing);
      sweeping = sweepSettledFits(db, later, issueRecorder(db, logs.logger));
      await Bun.sleep(200);
    } finally {
      release();
    }

    expect(await completing).toBe("ok");
    expect(await sweeping).toBe(0);
    expect(logs.records()).toEqual([]);
    expect(await fitsOf(loman.id)).toHaveLength(1);
    expect((await fitJobs()).map((j) => j.status)).toEqual(["done"]);
  });
});

describe("a fit lands without the company lock", () => {
  /** Claims the next fit job at `now`. */
  async function claimFit(now = t) {
    const [job] = await claimFor(db, workerId, LLM_CAPS, 1, 600, { now });
    if (!job) throw new Error("fit job not claimed");
    return job;
  }

  const passCtx = {
    logger: silentLogger,
    issues: { record: async () => {} },
    afterCommit: () => {},
  };

  test("a fit completion commits while another transaction holds the company", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    const job = await claimFit();
    let outcome: unknown;

    await whileCompanyHeld(db, loman.id, async () => {
      outcome = await completeJob(db, job, { output: MODEL_OUTPUT }, { now: t });
    });

    expect(outcome).toBe("ok");
    const [current] = await expectOneCurrentFit(db, loman.id, mail);
    expect(current?.snapshot.jobId).toBe(job.id);
  });

  test("a fit landing requests a re-evaluation; the lead's score moves after the pass", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await drainReevaluations(db, t);
    const before = (await leadOf(loman.id))?.score;

    await runFit({ score: 95 });

    expect((await leadOf(loman.id))?.score).toBe(before);
    expect(await drainReevaluations(db, at(1_000))).toBe(1);
    expect((await leadOf(loman.id))?.score).not.toBe(before);
  });

  test("a fit judged before a merge that committed during it is stale after the pass", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await db.update(companies).set({ mergeSeq: 3 }).where(eq(companies.id, loman.id));
    await sweep();
    const job = await claimFit();
    await db.update(companies).set({ mergeSeq: 4 }).where(eq(companies.id, loman.id));

    expect(await completeJob(db, job, { output: MODEL_OUTPUT }, { now: t })).toBe("ok");
    await drainReevaluations(db, at(1_000));

    const [current] = await expectOneCurrentFit(db, loman.id, mail);
    expect(current?.mergeSeq).toBe(3);
    expect(current?.staleAt).toEqual(at(1_000));
  });

  test("a fit completing while a pass marks its predecessor stale ends as the current fit", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    await runFit({ score: 40 });
    const [predecessor] = await fitsOf(loman.id);
    await db.transaction((tx) =>
      enqueueFit(tx, loman.id, mail, at(HOUR_MS), {
        priority: HIGH_PRIORITY,
        expedite: true,
        trigger: "requalified",
      }),
    );
    const job = await claimFit(at(HOUR_MS));
    await db
      .update(companies)
      .set({ mergeSeq: sql`${companies.mergeSeq} + 1` })
      .where(eq(companies.id, loman.id));
    await db.transaction((tx) => requestReevaluation(tx, loman.id, at(HOUR_MS)));
    const passing = await heldTransaction(db, async (tx) => {
      await lockCompany(tx, loman.id);
      await reevaluateCompany(tx, loman.id, at(2 * HOUR_MS), passCtx);
    });

    const completing = completeJob(
      db,
      job,
      { output: { ...MODEL_OUTPUT, score: 80 } },
      { now: at(HOUR_MS) },
    );
    try {
      await lockWaits(db, 1, completing);
    } finally {
      passing.release();
    }
    await passing.done;

    expect(await completing).toBe("ok");
    const rows = await expectOneCurrentFit(db, loman.id, mail);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.id).toBe(predecessor?.id as string);
    expect(rows[0]?.snapshot.jobId).toBe(job.id);
    expect(rows[1]?.staleAt).toEqual(at(2 * HOUR_MS));
    expect(rows[0]?.createdAt).toEqual(at(HOUR_MS));
  });

  test("two fits of one service completing at once end with one current fit", async () => {
    const mail = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await sweep();
    const [queued] = await fitJobs();
    await db.transaction((tx) => enqueue(tx, "qualify_fit", queued?.payload, { now: t }));
    const [first, second] = await claimFor(db, workerId, LLM_CAPS, 2, 600, { now: t });
    if (!first || !second) throw new Error("two fit jobs not claimed");
    let applied = () => {};
    const applying = new Promise<void>((resolve) => {
      applied = resolve;
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const winning = completeJob(
      db,
      first,
      { output: { ...MODEL_OUTPUT, score: 40 } },
      {
        now: t,
        afterApply: async () => {
          applied();
          await gate;
        },
      },
    );
    let losing: Promise<unknown> | undefined;
    let waiters: string[] = [];
    try {
      await untilApplying(applying, winning);
      losing = completeJob(
        db,
        second,
        { output: { ...MODEL_OUTPUT, score: 80 } },
        { now: at(1_000) },
      );
      await lockWaits(db, 1, losing);
      waiters = await lockWaiters(db);
    } finally {
      release();
    }

    expect([await winning, await losing]).toEqual(["ok", "ok"]);
    expect(waiters).toEqual([expect.stringMatching(/^insert into "fits"/)]);
    const rows = await expectOneCurrentFit(db, loman.id, mail);
    expect(rows.map((r) => [r.score, r.snapshot.jobId])).toEqual([
      [80, second.id],
      [40, first.id],
    ]);
  });
});

describe("researched fits", () => {
  const RESEARCH_MODEL = { provider: "openai", model: "deepseek-flash" } as const;
  const SOURCE = {
    n: 1,
    url: "https://news.example/loman-raises",
    title: "Loman raises a seed round",
    citedText: "Loman raised a seed round in 2026.",
  };

  /** Stores a done brief for the company, finished an hour before `t`. */
  async function storeBrief(companyId: string) {
    const [row] = await db
      .insert(companyResearch)
      .values({
        companyId,
        status: "done",
        provider: RESEARCH_MODEL.provider,
        model: RESEARCH_MODEL.model,
        brief: "## Funding\nLoman raised a seed round [w1].",
        sources: [SOURCE],
        createdAt: at(-2 * HOUR_MS),
        finishedAt: at(-HOUR_MS),
      })
      .returning({ id: companyResearch.id });
    if (!row) throw new Error("brief not stored");
    return row.id;
  }

  test("a fit citing a web source stores a web citation snapshot", async () => {
    await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    const researchId = await storeBrief(loman.id);
    await sweep();

    const { payload } = await runFit({
      rationale: [{ text: "Raised a seed round.", citations: ["w1"] }],
    });

    expect(payload.dossier.research?.sources.map((s) => s.ref)).toEqual(["w1"]);
    const key = `web:${createHash("sha1").update(SOURCE.url).digest("hex")}` as const;
    const [fit] = await fitsOf(loman.id);
    expect(fit?.rationale).toEqual([{ text: "Raised a seed round.", citationKeys: [key] }]);
    expect(fit?.citations).toEqual([
      {
        source: "web",
        key,
        url: SOURCE.url,
        title: SOURCE.title,
        citedText: SOURCE.citedText,
        researchedAt: at(-HOUR_MS).toISOString(),
      },
    ]);
    const snapshot = fit?.snapshot as { research?: unknown };
    expect(snapshot.research).toEqual({
      state: "done",
      researchId,
      provider: RESEARCH_MODEL.provider,
      model: RESEARCH_MODEL.model,
      researchedAt: at(-HOUR_MS).toISOString(),
    });
  });

  test("a fit queued with research on and the company not yet researched records waiting", async () => {
    const mailId = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await putLlmSettings(db, { research: RESEARCH_MODEL });

    await db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      await enqueueFit(tx, loman.id, mailId, t, {
        priority: HIGH_PRIORITY,
        expedite: true,
        trigger: "requalified",
      });
    });

    const [job] = await fitJobs();
    expect((job?.payload as QualifyFitPayload | undefined)?.research).toEqual({ state: "waiting" });
  });

  test("a fit queued with research off records none", async () => {
    const mailId = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();

    await db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      await enqueueFit(tx, loman.id, mailId, t, {
        priority: HIGH_PRIORITY,
        expedite: true,
        trigger: "requalified",
      });
    });

    const [job] = await fitJobs();
    expect((job?.payload as QualifyFitPayload | undefined)?.research).toEqual({ state: "none" });
  });

  test("a fit queued while research waits records waiting and no brief", async () => {
    const mailId = await createService(service("mail", [MX_GOOGLE]));
    const loman = await enrichedCompany();
    await putLlmSettings(db, { research: RESEARCH_MODEL });
    await db.transaction((tx) => queueResearch(tx, loman, RESEARCH_MODEL, t, 0));

    await db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      await enqueueFit(tx, loman.id, mailId, t, {
        priority: HIGH_PRIORITY,
        expedite: true,
        trigger: "requalified",
      });
    });

    const [job] = await fitJobs();
    const payload = job?.payload as QualifyFitPayload;
    expect(payload.research).toEqual({ state: "waiting" });
    expect(payload.dossier.research ?? null).toBeNull();
  });
});
