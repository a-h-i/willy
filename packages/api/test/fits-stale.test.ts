import { beforeEach, describe, expect, test } from "bun:test";
import { type QualifyFitPayload, type Rule, type Signal, signalKey } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq, isNull } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import { companies, fits, jobs, leads, services, signalFirstSeen, signals } from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { putResult } from "../src/flows/results";
import { noIssues } from "../src/issues/record";
import { requalifyLead } from "../src/leads/actions";
import { transitionLead } from "../src/leads/lifecycle";
import { enqueueFit } from "../src/qualify/enqueue";
import { sweepSettledFits } from "../src/qualify/sweep";
import { requestReevaluation } from "../src/reevaluation/mark";
import { reevaluateCompany } from "../src/reevaluation/pass";
import { evaluateCompany } from "../src/rules/evaluate";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  heldTransaction,
  insertFit,
  lockWaiters,
  lockWaits,
  resetDb,
  seedUser,
  testDb,
  untilApplying,
} from "./helpers";

let db: Db;
let workerId: string;
let userId: string;
const t = new Date("2026-12-01T10:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;
const at = (ms: number) => new Date(t.getTime() + ms);
/** Seeding 51 enriched companies runs about 550 sequential queries: 2.2 s idle, past bun's 5 s default under load. */
const SEEDING_51_COMPANIES_MS = 30_000;
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];
const ctx = { logger: silentLogger, issues: noIssues, afterCommit: () => {} };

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

type Company = typeof companies.$inferSelect;

async function createService() {
  const [row] = await db
    .insert(services)
    .values({
      slug: "mail",
      name: "Mail review",
      pitch: "mail pitch",
      priorityWeight: 1,
      active: true,
      activatedAt: ACTIVATED_AT,
      rules: [MX_GOOGLE],
      llmThreshold: 25,
    })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company enriched two hours ago with a Google MX signal, evaluated so its mail rule passes. */
async function enrichedCompany(domain = "loman.example"): Promise<Company> {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: "Loman Brothers", lastEnrichedAt: at(-2 * HOUR) })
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
  await db.transaction((tx) => evaluateCompany(tx, row.id, at(-2 * HOUR)));
  await factsDone(db, row.id, at(-2 * HOUR));
  return row;
}

/** A current fit for the company judged on its current merge, checked at `checkedAt`. */
async function fitted(companyId: string, serviceId: string, checkedAt = t) {
  const [company] = await db
    .select({ mergeSeq: companies.mergeSeq })
    .from(companies)
    .where(eq(companies.id, companyId));
  await insertFit(db, {
    mergeSeq: company?.mergeSeq ?? 0,
    companyId,
    serviceId,
    score: 72,
    rationale: [],
    disqualifiers: [],
    citations: [],
    ruleScore: 30,
    model: "qwen3:32b",
    promptVersion: "qualify-v1",
    createdAt: checkedAt,
  });
  await db.update(leads).set({ fitsCheckedAt: checkedAt }).where(eq(leads.companyId, companyId));
}

const mergeSeqOf = async (companyId: string) =>
  (await db.select({ n: companies.mergeSeq }).from(companies).where(eq(companies.id, companyId)))[0]
    ?.n ?? 0;

/** Stores a wikidata result with this team size and marks the company for a merge, as a landing does. */
function store(company: Company, count: number, now: Date) {
  return db.transaction(async (tx) => {
    const finding = {
      kind: "team_size" as const,
      value: { count },
      sources: [{ url: "https://www.wikidata.org/wiki/Q4242" }],
      jobId: null,
    };
    await putResult(tx, company.id, "wikidata", { findings: [finding] }, null, now);
    await requestReevaluation(tx, company.id, now, { merge: true });
  });
}

/** Lands a wikidata result with this team size and runs the pass; "changed" when the merge counted. */
async function land(company: Company, count: number, now: Date) {
  const before = await mergeSeqOf(company.id);
  await store(company, count, now);
  await drainReevaluations(db, now);
  return (await mergeSeqOf(company.id)) > before ? "changed" : "same";
}

function move(companyId: string, to: "ready" | "cold" | "contacted", now = t) {
  return transitionLead(
    db,
    companyId,
    { to, services: to === "contacted" ? ["mail"] : [] },
    now,
    userId,
  );
}

function sweep(now: Date, limit?: number) {
  return sweepSettledFits(db, now, noIssues, limit);
}

/** Leases the oldest claimable fit job at `claimAt`. */
async function claimFit(claimAt: Date) {
  const [job] = await claimFor(db, workerId, LLM_CAPS, 1, 3600, { now: claimAt });
  if (!job) throw new Error("fit job not claimed");
  return job;
}

/** Completes a leased fit job at `now`. */
async function completeFit(job: { id: string; type: string; leaseToken: string }, now: Date) {
  const output = {
    rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
    disqualifiers: [],
    score: 72,
  };
  expect(await completeJob(db, job, { output }, { now })).toBe("ok");
}

async function runFit(now: Date) {
  await completeFit(await claimFit(now), now);
}

const fitJobs = () =>
  db.select().from(jobs).where(eq(jobs.type, "qualify_fit")).orderBy(asc(jobs.createdAt));

const queuedFor = async () =>
  (await fitJobs())
    .filter((j) => j.status === "queued")
    .map((j) => (j.payload as QualifyFitPayload).companyId);

function fitsOf(companyId: string) {
  return db
    .select()
    .from(fits)
    .where(eq(fits.companyId, companyId))
    .orderBy(asc(fits.createdAt), asc(fits.supersededAt));
}

async function currentFit(companyId: string) {
  const [row] = await db
    .select()
    .from(fits)
    .where(and(eq(fits.companyId, companyId), isNull(fits.supersededAt)));
  return row;
}

async function leadOf(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  if (!row) throw new Error("lead missing");
  return row;
}

let mail: string;

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  userId = (await seedUser(db)).id;
  workerId = (await createWorkerToken(db, "w1")).id;
  mail = await createService();
});

describe("stale fits", () => {
  test("a changed merge marks a prospect's current fit stale and the settled sweep queues one refit at the rule score", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);

    expect(await land(loman, 85, at(HOUR))).toBe("changed");

    expect((await currentFit(loman.id))?.staleAt).toEqual(at(HOUR));
    expect(await sweep(at(3 * HOUR))).toBe(1);
    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    expect(job).toMatchObject({ status: "queued", priority: 30 });
    expect((job?.payload as QualifyFitPayload | undefined)?.mergeSeq).toBe(1);
  });

  test("the stale fit stays current until the refit lands, then is superseded and the new one is not stale", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    await land(loman, 85, at(HOUR));
    await sweep(at(3 * HOUR));

    expect((await currentFit(loman.id))?.staleAt).toEqual(at(HOUR));
    await runFit(at(4 * HOUR));

    const [old, refit, ...rest] = await fitsOf(loman.id);
    expect(rest).toEqual([]);
    expect(old).toEqual(expect.objectContaining({ staleAt: at(HOUR), supersededAt: at(4 * HOUR) }));
    expect(refit).toMatchObject({ staleAt: null, supersededAt: null });
  });

  test("a prospect whose refit is queued is not due again until a newer stale mark", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    await land(loman, 85, at(HOUR));
    await sweep(at(3 * HOUR));

    expect(await sweep(at(4 * HOUR))).toBe(0);
    expect((await leadOf(loman.id)).fitsCheckedAt).toEqual(at(3 * HOUR));

    expect(await land(loman, 90, at(5 * HOUR))).toBe("changed");
    expect(await sweep(at(6 * HOUR))).toBe(0);
    expect((await leadOf(loman.id)).fitsCheckedAt).toEqual(at(6 * HOUR));
    expect(await fitJobs()).toHaveLength(1);
  });

  test("a same-value re-landing marks nothing stale", async () => {
    const loman = await enrichedCompany();
    expect(await land(loman, 85, at(-90 * MINUTE))).toBe("changed");
    await fitted(loman.id, mail);

    expect(await land(loman, 85, at(HOUR))).not.toBe("changed");

    expect((await currentFit(loman.id))?.staleAt).toBeNull();
    const [row] = await db.select().from(companies).where(eq(companies.id, loman.id));
    expect(row?.mergeSeq).toBe(1);
    expect(await sweep(at(3 * HOUR))).toBe(0);
  });

  test("the fit of a contacted lead, and of a cold lead that was once contacted, is left; a cold lead never contacted is refitted", async () => {
    const biff = await enrichedCompany("biff.example");
    const charley = await enrichedCompany("charley.example");
    const happy = await enrichedCompany("happy.example");
    for (const c of [biff, charley, happy]) await fitted(c.id, mail);
    await move(biff.id, "contacted");
    await move(happy.id, "contacted");
    await move(happy.id, "cold", at(MINUTE));
    await move(charley.id, "cold");

    for (const c of [biff, charley, happy]) await land(c, 85, at(HOUR));

    expect((await currentFit(biff.id))?.staleAt).toBeNull();
    expect((await currentFit(happy.id))?.staleAt).toBeNull();
    expect((await currentFit(charley.id))?.staleAt).toEqual(at(HOUR));
    expect(await sweep(at(3 * HOUR))).toBe(1);
    expect(await queuedFor()).toEqual([charley.id]);
  });

  test("a ready lead moved by the user, with a stale fit, gets its refit and is stamped", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    await move(loman.id, "ready");
    await land(loman, 85, at(HOUR));

    expect(await sweep(at(3 * HOUR))).toBe(1);

    expect(await queuedFor()).toEqual([loman.id]);
    expect(await leadOf(loman.id)).toEqual(
      expect.objectContaining({
        status: "ready",
        userActedAt: t,
        fitsCheckedAt: at(3 * HOUR),
      }),
    );
  });

  test("a hand-moved cold lead never contacted gets its refit and is stamped", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    await move(loman.id, "cold");
    await land(loman, 85, at(HOUR));

    expect(await sweep(at(3 * HOUR))).toBe(1);

    expect(await queuedFor()).toEqual([loman.id]);
    expect(await leadOf(loman.id)).toEqual(
      expect.objectContaining({
        status: "cold",
        fitsCheckedAt: at(3 * HOUR),
      }),
    );
  });

  test("a lead that reached contacted and is now cold gets none", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    await move(loman.id, "contacted");
    await move(loman.id, "cold", at(MINUTE));
    await land(loman, 85, at(HOUR));

    expect(await sweep(at(3 * HOUR))).toBe(0);

    expect(await fitJobs()).toEqual([]);
    expect((await leadOf(loman.id)).fitsCheckedAt).toEqual(t);
  });

  test("a contacted lead dragged back to ready is reset: its fit is queued and its stale marks count again", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    await move(loman.id, "contacted");
    await move(loman.id, "ready", at(MINUTE));

    expect(await queuedFor()).toEqual([loman.id]);
    await runFit(at(2 * MINUTE));
    await land(loman, 85, at(HOUR));

    expect((await currentFit(loman.id))?.staleAt).toEqual(at(HOUR));
    expect(await sweep(at(3 * HOUR))).toBe(1);
  });

  test("a contacted transition before the reset no longer stops refits", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    await move(loman.id, "contacted");
    await move(loman.id, "cold", at(MINUTE));
    await requalifyLead(db, loman.id, undefined, at(2 * MINUTE), userId);
    await runFit(at(3 * MINUTE));
    await move(loman.id, "cold", at(4 * MINUTE));

    await land(loman, 85, at(HOUR));

    expect((await currentFit(loman.id))?.staleAt).toEqual(at(HOUR));
    expect(await sweep(at(3 * HOUR))).toBe(1);
    expect(await queuedFor()).toEqual([loman.id]);
  });

  test("the old fits stay current until the new fit lands", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    const old = await currentFit(loman.id);
    await move(loman.id, "contacted");
    await requalifyLead(db, loman.id, undefined, at(MINUTE), userId);

    expect(await currentFit(loman.id)).toMatchObject({ id: old?.id, supersededAt: null });
    await runFit(at(2 * MINUTE));

    const [first, refit, ...rest] = await fitsOf(loman.id);
    expect(rest).toEqual([]);
    expect(first).toEqual(expect.objectContaining({ id: old?.id, supersededAt: at(2 * MINUTE) }));
    expect(refit?.supersededAt).toBeNull();
  });

  test("after the reset willy moves the lead between new and ready", async () => {
    const loman = await enrichedCompany();
    await move(loman.id, "contacted");
    await requalifyLead(db, loman.id, undefined, at(MINUTE), userId);
    expect((await leadOf(loman.id)).status).toBe("new");

    await runFit(at(2 * MINUTE));
    await drainReevaluations(db, at(2 * MINUTE));

    expect(await leadOf(loman.id)).toEqual(
      expect.objectContaining({ status: "ready", statusAt: at(2 * MINUTE) }),
    );
  });

  test("two changed merges inside the settle hour cost one refit", async () => {
    const loman = await enrichedCompany();
    await fitted(loman.id, mail);
    await db.transaction((tx) =>
      enqueueStep(
        tx,
        loman,
        "enrich_github",
        "enrich_github",
        { domain: loman.domain, name: loman.name, githubLinks: [] },
        at(HOUR),
      ),
    );
    await land(loman, 85, at(HOUR));
    expect(await sweep(at(90 * MINUTE))).toBe(0);
    await land(loman, 90, at(100 * MINUTE));

    expect(await sweep(at(2 * HOUR + MINUTE))).toBe(1);
    expect(await sweep(at(3 * HOUR))).toBe(0);

    const [job, ...rest] = await fitJobs();
    expect(rest).toEqual([]);
    const payload = job?.payload as QualifyFitPayload | undefined;
    const facts = (payload?.dossier.signals ?? []).filter((s) => s.type === "team_size");
    expect(facts.map((s) => s.value)).toMatchObject([{ count: 90 }]);
  });

  test("a changed merge makes a prospect's fit stale after the pass; a fit landing during the merge is stale after the next pass", async () => {
    const loman = await enrichedCompany();
    const biff = await enrichedCompany("biff.example");
    await fitted(loman.id, mail);
    await sweep(t);
    const job = await claimFit(t);
    await store(loman, 85, at(10 * MINUTE));
    await store(biff, 85, at(10 * MINUTE));
    expect((await currentFit(loman.id))?.staleAt).toBeNull();

    await drainReevaluations(db, at(10 * MINUTE));
    expect((await currentFit(loman.id))?.staleAt).toEqual(at(10 * MINUTE));

    await store(biff, 90, at(15 * MINUTE));
    const pass = await heldTransaction(db, async (tx) => {
      await lockCompany(tx, biff.id);
      await reevaluateCompany(tx, biff.id, at(15 * MINUTE), ctx);
    });
    const landing = completeJob(
      db,
      job,
      {
        output: {
          rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
          disqualifiers: [],
          score: 72,
        },
      },
      { now: at(20 * MINUTE) },
    );
    await lockWaits(db, 1, landing);
    pass.release();
    await pass.done;

    expect(await landing).toBe("ok");
    expect((await currentFit(biff.id))?.staleAt).toBeNull();
    await drainReevaluations(db, at(20 * MINUTE));
    expect((await currentFit(biff.id))?.staleAt).toEqual(at(20 * MINUTE));
  });

  test("a pass whose stale mark waits on a landing's superseded fit leaves the new fit to the next pass", async () => {
    const loman = await enrichedCompany();
    await sweep(t);
    await runFit(t);
    await db.transaction((tx) =>
      enqueueFit(tx, loman.id, mail, at(MINUTE), {
        priority: 30,
        expedite: false,
        trigger: "requalified",
      }),
    );
    const job = await claimFit(at(MINUTE));
    await store(loman, 85, at(10 * MINUTE));

    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let applied = () => {};
    const holding = new Promise<void>((resolve) => {
      applied = resolve;
    });
    // The landing holds its superseded predecessor and its new fit until released.
    const landing = completeJob(
      db,
      job,
      {
        output: {
          rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
          disqualifiers: [],
          score: 72,
        },
      },
      {
        now: at(20 * MINUTE),
        afterApply: async () => {
          applied();
          await gate;
        },
      },
    );
    await untilApplying(holding, landing);
    const passing = db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      await reevaluateCompany(tx, loman.id, at(20 * MINUTE), ctx);
    });
    try {
      await lockWaits(db, 1, passing);
      expect(await lockWaiters(db)).toEqual([expect.stringContaining('update "fits"')]);
    } finally {
      release();
    }

    expect(await landing).toBe("ok");
    await passing;
    expect((await currentFit(loman.id))?.staleAt).toBeNull();
    await drainReevaluations(db, at(30 * MINUTE));
    expect((await currentFit(loman.id))?.staleAt).toEqual(at(30 * MINUTE));
  });

  test("a fit leased across a changed merge is stale after the pass and is redone by the next sweep", async () => {
    const loman = await enrichedCompany();
    await sweep(t);
    const job = await claimFit(t);
    await land(loman, 85, at(10 * MINUTE));

    await completeFit(job, at(20 * MINUTE));
    await drainReevaluations(db, at(20 * MINUTE));

    expect((await currentFit(loman.id))?.staleAt).toEqual(at(20 * MINUTE));
    expect(await sweep(at(2 * HOUR))).toBe(1);
    await runFit(at(3 * HOUR));
    expect((await currentFit(loman.id))?.staleAt).toBeNull();
  });

  test("a merge committed before the fit's dossier was built does not make the fit land stale, whatever the clocks say", async () => {
    const loman = await enrichedCompany();
    await land(loman, 85, at(30 * MINUTE));

    expect(await sweep(t)).toBe(1);
    await runFit(at(MINUTE));

    expect((await currentFit(loman.id))?.staleAt).toBeNull();
  });

  test(
    "51 stale prospects do not keep a newly enriched lead from its first fit",
    async () => {
      const stale: Company[] = [];
      for (let i = 0; i < 51; i++) {
        const c = await enrichedCompany(`a${String(i).padStart(2, "0")}.example`);
        await fitted(c.id, mail, at(-HOUR));
        await db
          .update(fits)
          .set({ staleAt: at(-30 * MINUTE) })
          .where(eq(fits.companyId, c.id));
        stale.push(c);
      }
      const newcomer = await enrichedCompany("zz.example");

      expect(await sweep(t, 50)).toBe(50);
      expect(await queuedFor()).not.toContain(newcomer.id);
      expect(await sweep(at(MINUTE), 50)).toBe(2);

      const queued = await queuedFor();
      expect(queued).toContain(newcomer.id);
      expect(queued).toContain(stale[50]?.id as string);
    },
    SEEDING_51_COMPANIES_MS,
  );
});
