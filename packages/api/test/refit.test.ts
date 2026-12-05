import { beforeEach, describe, expect, test } from "bun:test";
import {
  QUALIFY_PROMPT_VERSION,
  type Rule,
  type Service,
  type Signal,
  signalKey,
} from "@willy/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companyResearch,
  fits,
  flowResults,
  flowRuns,
  jobs,
  leads,
  services,
  signalFirstSeen,
  signals,
} from "../src/db/schema";
import { BACKFILL_PRIORITY } from "../src/flows/backfill";
import { refreshProspects } from "../src/leads/refresh-prospects";
import { enqueueFit } from "../src/qualify/enqueue";
import { queueResearch } from "../src/research/queue";
import { queueTraits } from "../src/research/traits";
import { evaluateCompany } from "../src/rules/evaluate";
import { putLlmSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  heldTransaction,
  insertFit,
  lockWaits,
  resetDb,
  sessionFor,
  testDb,
  untilApplying,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00.000Z");
const HOUR_MS = 3_600_000;
const at = (offsetMs: number) => new Date(t.getTime() + offsetMs);
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];
const CURRENT = QUALIFY_PROMPT_VERSION;

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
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

async function createService(slug: string, rules: Rule[], overrides: Partial<Service> = {}) {
  const input: Service = {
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
  const [row] = await db
    .insert(services)
    .values({ ...input, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company with a Google MX signal, evaluated against the services. */
async function evaluatedCompany(domain: string) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: domain, lastEnrichedAt: at(-2 * HOUR_MS) })
    .returning();
  if (!row) throw new Error("company not created");
  const key = signalKey(MX);
  await db.insert(signals).values({
    companyId: row.id,
    step: MX.step,
    type: MX.type,
    value: MX.value,
    url: MX.url,
    strength: MX.strength,
    evidence: MX.evidence ?? null,
    observedAt: new Date(MX.observedAt),
    key,
  });
  await db
    .insert(signalFirstSeen)
    .values({ companyId: row.id, key, firstSeenAt: new Date(MX.observedAt) });
  await db.transaction((tx) => evaluateCompany(tx, row.id, at(-2 * HOUR_MS)));
  return row;
}

/** Stores the current fit of a company for a service, made with the given prompt version. */
async function currentFit(companyId: string, serviceId: string, promptVersion = "qualify-v2") {
  await insertFit(db, {
    companyId,
    serviceId,
    score: 60,
    rationale: [{ text: "Uses Google mail.", citationKeys: [] }],
    disqualifiers: [],
    citations: [],
    ruleScore: 30,
    model: "qwen3:32b",
    promptVersion,
    createdAt: at(-HOUR_MS),
  });
}

function fitJobs() {
  return db.select().from(jobs).where(eq(jobs.type, "qualify_fit")).orderBy(jobs.idempotencyKey);
}

function fitsOf(companyId: string) {
  return db.select().from(fits).where(eq(fits.companyId, companyId)).orderBy(fits.createdAt);
}

const CURRENT_RESULT = {
  output: {
    rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
    disqualifiers: [],
    score: 70,
  },
};

function claimFit(now: Date) {
  return claimFor(db, workerId, LLM_CAPS, 1, 600, { now });
}

/** Runs `prospects:refresh --fits --version <current>` and returns the companies it queued for. */
async function refit(now: Date, limit = 200) {
  const out = await refreshProspects(db, now, {
    flows: ["fits"],
    version: CURRENT,
    limit,
    dryRun: false,
  });
  return out.fits?.queued;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("prospects refresh --fits --version", () => {
  test("with research off a qualify-v4 fit stays current", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const loman = await evaluatedCompany("loman.example");
    const happy = await evaluatedCompany("happy.example");
    await currentFit(loman.id, mail, "qualify-v4");
    await currentFit(happy.id, mail, "qualify-v3");

    expect(await refit(t)).toBe(1);
    expect((await fitJobs()).map((j) => j.idempotencyKey)).toEqual([`fit:${happy.id}:${mail}`]);

    await putLlmSettings(db, { research: { provider: "openai", model: "deepseek-flash" } });
    const [brief] = await db
      .insert(companyResearch)
      .values({
        companyId: loman.id,
        status: "done",
        provider: "openai",
        model: "deepseek-flash",
        brief: "## Company\nLoman sells supplies.",
        createdAt: at(-HOUR_MS),
        finishedAt: at(-HOUR_MS),
        expiresAt: at(30 * 24 * HOUR_MS),
      })
      .returning();
    await db.insert(flowResults).values({
      companyId: loman.id,
      node: "traits",
      data: { researchId: brief?.id, traits: [] },
      landedAt: at(-HOUR_MS),
    });

    expect(await refit(at(1_000))).toBe(1);
    expect((await fitJobs()).map((j) => j.idempotencyKey)).toContain(`fit:${loman.id}:${mail}`);
  });

  test("the prompt-changed pass skips a company whose research is pending or due", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    await putLlmSettings(db, { research: { provider: "openai", model: "deepseek-flash" } });
    const model = { provider: "openai", model: "deepseek-flash" } as const;
    const brief = (companyId: string, expiresAt: Date) => ({
      companyId,
      status: "done" as const,
      provider: "openai",
      model: "deepseek-flash",
      brief: "## Company\nA company.",
      createdAt: at(-HOUR_MS),
      finishedAt: at(-HOUR_MS),
      expiresAt,
    });
    const researching = await evaluatedCompany("researching.example");
    const traiting = await evaluatedCompany("traiting.example");
    const expired = await evaluatedCompany("expired.example");
    const fresh = await evaluatedCompany("fresh.example");
    for (const c of [researching, traiting, expired, fresh]) {
      await currentFit(c.id, mail, "qualify-v4");
      await db.insert(flowRuns).values({ companyId: c.id, startedAt: at(-2 * HOUR_MS) });
    }
    await sessionFor(db, workerId, ["llm:openai:deepseek-flash"], { now: at(-HOUR_MS) });
    await db.transaction((tx) => queueResearch(tx, researching, model, at(-HOUR_MS), 0));
    const [row] = await db
      .insert(companyResearch)
      .values(brief(traiting.id, at(29 * 24 * HOUR_MS)))
      .returning();
    if (!row) throw new Error("research row not created");
    await db.transaction((tx) => queueTraits(tx, traiting, row, at(-HOUR_MS), 0));
    await db.insert(companyResearch).values(brief(expired.id, at(-1_000)));
    const [fresher] = await db
      .insert(companyResearch)
      .values(brief(fresh.id, at(29 * 24 * HOUR_MS)))
      .returning();
    await db.insert(flowResults).values({
      companyId: fresh.id,
      node: "traits",
      data: { researchId: fresher?.id, traits: [] },
      landedAt: at(-HOUR_MS),
    });

    expect(await refit(t)).toBe(1);
    expect((await fitJobs()).map((j) => j.idempotencyKey)).toEqual([`fit:${fresh.id}:${mail}`]);
  });

  test("with research on a prospect that cannot be researched yet is refitted", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    await putLlmSettings(db, { research: { provider: "openai", model: "deepseek-flash" } });
    const loman = await evaluatedCompany("loman.example");
    await currentFit(loman.id, mail, "qualify-v4");

    expect(await refit(t)).toBe(1);
    expect((await fitJobs()).map((j) => j.idempotencyKey)).toEqual([`fit:${loman.id}:${mail}`]);
  });

  test("refit queues one fit job per current fit of another prompt version, skips disqualified rules, inactive services and leads that are not prospects, and a second run creates none", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const banned = await createService("banned", [
      MX_GOOGLE,
      { ...MX_GOOGLE, id: "no-google", effect: { disqualify: true } },
    ]);
    const retired = await createService("retired", [MX_GOOGLE], { active: false });
    const loman = await evaluatedCompany("loman.example");
    const happy = await evaluatedCompany("happy.example");
    const charley = await evaluatedCompany("charley.example");
    const biff = await evaluatedCompany("biff.example");
    await currentFit(loman.id, mail);
    await currentFit(loman.id, banned);
    await currentFit(loman.id, retired);
    await currentFit(happy.id, mail, "qualify-v1");
    await currentFit(charley.id, mail, CURRENT);
    await currentFit(biff.id, mail);
    await db.update(leads).set({ status: "contacted" }).where(eq(leads.companyId, biff.id));

    expect(await refit(t)).toBe(2);

    const queued = await fitJobs();
    expect(queued.map((j) => [j.idempotencyKey, j.priority, j.runAfter, j.status])).toEqual(
      [
        [`fit:${happy.id}:${mail}`, BACKFILL_PRIORITY, t, "queued"],
        [`fit:${loman.id}:${mail}`, BACKFILL_PRIORITY, t, "queued"],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );

    expect(await refit(at(1_000))).toBe(0);
    expect((await fitJobs()).map((j) => [j.idempotencyKey, j.updatedAt])).toEqual(
      queued.map((j) => [j.idempotencyKey, j.updatedAt]),
    );
  });

  test("the prompt refit is prompt_changed", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const loman = await evaluatedCompany("loman.example");
    await currentFit(loman.id, mail);

    expect(await refit(t)).toBe(1);

    expect((await fitJobs()).map((j) => (j.payload as { trigger?: string }).trigger)).toEqual([
      "prompt_changed",
    ]);
  });

  test("each run takes at most limit companies, best first then by domain, and the next run goes on from there", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const loman = await evaluatedCompany("loman.example");
    const happy = await evaluatedCompany("happy.example");
    const biff = await evaluatedCompany("biff.example");
    for (const company of [loman, happy, biff]) await currentFit(company.id, mail);

    expect(await refit(t, 2)).toBe(2);
    expect((await fitJobs()).map((j) => j.idempotencyKey).sort()).toEqual(
      [`fit:${biff.id}:${mail}`, `fit:${happy.id}:${mail}`].sort(),
    );

    expect(await refit(t, 2)).toBe(1);
    expect(await fitJobs()).toHaveLength(3);
  });

  test("a fit whose job is running is neither queued again nor counted against the limit", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const biff = await evaluatedCompany("biff.example");
    const loman = await evaluatedCompany("loman.example");
    await currentFit(biff.id, mail);
    await currentFit(loman.id, mail);
    expect(await refit(t, 1)).toBe(1);
    await claimFit(t);

    expect(await refit(at(1_000), 1)).toBe(1);

    expect((await fitJobs()).map((j) => [j.idempotencyKey, j.status])).toEqual(
      [
        [`fit:${biff.id}:${mail}`, "leased"],
        [`fit:${loman.id}:${mail}`, "queued"],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
  });

  test("the old fit stays current until the current fit replaces it", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const loman = await evaluatedCompany("loman.example");
    await currentFit(loman.id, mail);

    await refit(t);

    const [old] = await fitsOf(loman.id);
    expect(old?.supersededAt).toBeNull();
    expect(old?.staleAt).toBeNull();
    expect(old?.promptVersion).toBe("qualify-v2");

    const done = at(HOUR_MS);
    const [job] = await claimFit(done);
    if (!job) throw new Error("fit job not claimed");
    expect(await completeJob(db, job, CURRENT_RESULT, { now: done })).toBe("ok");

    const [replaced, current] = await fitsOf(loman.id);
    expect(replaced?.supersededAt).toEqual(done);
    expect(current?.supersededAt).toBeNull();
    expect(current?.promptVersion).toBe(CURRENT);
    expect(await refit(at(2 * HOUR_MS))).toBe(0);
  });

  test("a refit and a fit job completing for the same company do not deadlock", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const biff = await evaluatedCompany("biff.example");
    const loman = await evaluatedCompany("loman.example");
    await currentFit(biff.id, mail);
    await currentFit(loman.id, mail);
    const later = at(HOUR_MS);
    // Holding biff's row parks the refit after its read, before it reaches loman.
    const biffHeld = await heldTransaction(db, (tx) =>
      tx.select().from(companies).where(eq(companies.id, biff.id)).for("update"),
    );
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refitting: Promise<number | undefined> | undefined;
    let completing: Promise<unknown> | undefined;
    try {
      refitting = refit(later);
      await lockWaits(db, 1, refitting);
      await db.transaction((tx) =>
        enqueueFit(tx, loman.id, mail, later, { priority: 30, expedite: false, trigger: "first" }),
      );
      const [job] = await claimFit(later);
      if (!job) throw new Error("fit job not claimed");
      let jobLocked = () => {};
      const locked = new Promise<void>((resolve) => {
        jobLocked = resolve;
      });
      completing = completeJob(db, job, CURRENT_RESULT, {
        now: later,
        beforeApply: async () => {
          jobLocked();
          await gate;
        },
      });
      await untilApplying(locked, completing);
      biffHeld.release();
      await biffHeld.done;
      await lockWaits(db, 1, refitting);
    } finally {
      biffHeld.release();
      release();
      await biffHeld.done.catch(() => {});
    }

    expect(await completing).toBe("ok");
    expect(await refitting).toBe(1);
    const current = await db
      .select({ promptVersion: fits.promptVersion })
      .from(fits)
      .where(and(eq(fits.companyId, loman.id), isNull(fits.supersededAt)));
    expect(current).toEqual([{ promptVersion: CURRENT }]);
    expect((await fitJobs()).map((j) => [j.idempotencyKey, j.status])).toEqual(
      [
        [`fit:${biff.id}:${mail}`, "queued"],
        [`fit:${loman.id}:${mail}`, "done"],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
  });
});
