import { beforeEach, describe, expect, test } from "bun:test";
import {
  type QualifyFitResult,
  type Rule,
  type Service,
  type Signal,
  signalKey,
} from "@willy/shared";
import { and, eq, isNull } from "drizzle-orm";
import { backfillArgs } from "../src/cli/m6-backfill";
import type { Db } from "../src/db/client";
import { companies, fits, jobs, leads, services, signalFirstSeen, signals } from "../src/db/schema";
import { complete } from "../src/jobs/queue";
import { enqueueFit } from "../src/qualify/enqueue";
import { refitOldPromptFits } from "../src/qualify/refit";
import { evaluateCompany } from "../src/rules/evaluate";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  applierOf,
  claimFor,
  heldTransaction,
  insertFit,
  lockWaits,
  QUALIFY_PROMPT,
  resetDb,
  testDb,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-01T10:00:00.000Z");
const HOUR_MS = 3_600_000;
const at = (offsetMs: number) => new Date(t.getTime() + offsetMs);
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];
const V3 = "qualify-v3";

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
  await db.transaction((tx) => evaluateCompany(tx, row.id, at(-2 * HOUR_MS), "signals"));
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

const V3_RESULT: QualifyFitResult = {
  rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
  disqualifiers: [],
  score: 70,
  citedRefs: ["s1"],
  provider: "ollama",
  model: "qwen3:32b",
  fragments: [],
  promptVersion: V3,
};

function claimFit(now: Date) {
  return claimFor(db, workerId, LLM_CAPS, 1, 600, { now, prompts: [QUALIFY_PROMPT] });
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

describe("refitOldPromptFits", () => {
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
    await currentFit(charley.id, mail, V3);
    await currentFit(biff.id, mail);
    await db.update(leads).set({ status: "contacted" }).where(eq(leads.companyId, biff.id));

    expect(await refitOldPromptFits(db, V3, t)).toBe(2);

    const queued = await fitJobs();
    expect(queued.map((j) => [j.idempotencyKey, j.priority, j.runAfter, j.status])).toEqual(
      [
        [`fit:${happy.id}:${mail}`, 30, t, "queued"],
        [`fit:${loman.id}:${mail}`, 30, t, "queued"],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );

    expect(await refitOldPromptFits(db, V3, at(1_000))).toBe(0);
    expect((await fitJobs()).map((j) => [j.idempotencyKey, j.updatedAt])).toEqual(
      queued.map((j) => [j.idempotencyKey, j.updatedAt]),
    );
  });

  test("the prompt refit is prompt_changed", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const loman = await evaluatedCompany("loman.example");
    await currentFit(loman.id, mail);

    expect(await refitOldPromptFits(db, V3, t)).toBe(1);

    expect((await fitJobs()).map((j) => (j.payload as { trigger?: string }).trigger)).toEqual([
      "prompt_changed",
    ]);
  });

  test("each run takes at most limit fits in domain order and the next run goes on from there", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const loman = await evaluatedCompany("loman.example");
    const happy = await evaluatedCompany("happy.example");
    const biff = await evaluatedCompany("biff.example");
    for (const company of [loman, happy, biff]) await currentFit(company.id, mail);

    expect(await refitOldPromptFits(db, V3, t, 2)).toBe(2);
    expect((await fitJobs()).map((j) => j.idempotencyKey).sort()).toEqual(
      [`fit:${biff.id}:${mail}`, `fit:${happy.id}:${mail}`].sort(),
    );

    expect(await refitOldPromptFits(db, V3, t, 2)).toBe(1);
    expect(await fitJobs()).toHaveLength(3);
  });

  test("a fit whose job is running is neither queued again nor counted against the limit", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const biff = await evaluatedCompany("biff.example");
    const loman = await evaluatedCompany("loman.example");
    await currentFit(biff.id, mail);
    await currentFit(loman.id, mail);
    expect(await refitOldPromptFits(db, V3, t, 1)).toBe(1);
    await claimFit(t);

    expect(await refitOldPromptFits(db, V3, at(1_000), 1)).toBe(1);

    expect((await fitJobs()).map((j) => [j.idempotencyKey, j.status])).toEqual(
      [
        [`fit:${biff.id}:${mail}`, "leased"],
        [`fit:${loman.id}:${mail}`, "queued"],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
  });

  test("the old fit stays current until the v3 fit replaces it", async () => {
    const mail = await createService("mail", [MX_GOOGLE]);
    const loman = await evaluatedCompany("loman.example");
    await currentFit(loman.id, mail);

    await refitOldPromptFits(db, V3, t);

    const [old] = await fitsOf(loman.id);
    expect(old?.supersededAt).toBeNull();
    expect(old?.staleAt).toBeNull();
    expect(old?.promptVersion).toBe("qualify-v2");

    const done = at(HOUR_MS);
    const [job] = await claimFit(done);
    if (!job) throw new Error("fit job not claimed");
    expect(
      await complete(db, job.id, job.leaseToken, V3_RESULT, applierOf("qualify_fit"), {
        now: done,
      }),
    ).toBe("ok");

    const [replaced, current] = await fitsOf(loman.id);
    expect(replaced?.supersededAt).toEqual(done);
    expect(current?.supersededAt).toBeNull();
    expect(current?.promptVersion).toBe(V3);
    expect(await refitOldPromptFits(db, V3, at(2 * HOUR_MS))).toBe(0);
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
    const refitting = refitOldPromptFits(db, V3, later);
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
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const completing = complete(
      db,
      job.id,
      job.leaseToken,
      V3_RESULT,
      async (tx, applied, now) => {
        jobLocked();
        await gate;
        await applierOf("qualify_fit")(tx, applied, now);
      },
      { now: later },
    );
    await locked;
    biffHeld.release();
    await biffHeld.done;
    await lockWaits(db, 1, refitting);
    release();

    expect(await completing).toBe("ok");
    expect(await refitting).toBe(1);
    const current = await db
      .select({ promptVersion: fits.promptVersion })
      .from(fits)
      .where(and(eq(fits.companyId, loman.id), isNull(fits.supersededAt)));
    expect(current).toEqual([{ promptVersion: V3 }]);
    expect((await fitJobs()).map((j) => [j.idempotencyKey, j.status])).toEqual(
      [
        [`fit:${biff.id}:${mail}`, "queued"],
        [`fit:${loman.id}:${mail}`, "done"],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
  });
});

describe("refit: the command line", () => {
  test("fits takes a required --version and an optional --limit, 200 by default", () => {
    expect(backfillArgs(["fits", "--version", V3])).toEqual({
      command: "fits",
      version: V3,
      limit: 200,
    });
    expect(backfillArgs(["--", "fits", "--version", V3, "--limit", "5"])).toEqual({
      command: "fits",
      version: V3,
      limit: 5,
    });
    expect(backfillArgs(["fits", "--limit", "7", "--version", "qualify-v4"])).toEqual({
      command: "fits",
      version: "qualify-v4",
      limit: 7,
    });
  });

  test("fits refuses a missing or empty version, a bad limit or an unknown option", () => {
    expect(backfillArgs(["fits"])).toBeNull();
    expect(backfillArgs(["fits", "--limit", "5"])).toBeNull();
    expect(backfillArgs(["fits", "--version", V3, "--limit", "0"])).toBeNull();
    expect(backfillArgs(["fits", "--version", V3, "--limit"])).toBeNull();
    expect(backfillArgs(["fits", "--version"])).toBeNull();
    expect(backfillArgs(["fits", "--version", "--limit", "5"])).toBeNull();
    expect(backfillArgs(["fits", "--version", V3, "--force"])).toBeNull();
    expect(backfillArgs(["fits", "--version", V3, "--limit", "5", "--limit", "6"])).toBeNull();
  });
});
