import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type Rule, type Signal, type SiteMeta, signalKey } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { eq, sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import {
  companies,
  fits,
  issues,
  leads,
  reevaluations,
  ruleResults,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
} from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { putResult } from "../src/flows/results";
import { type IssueRecorder, issueRecorder } from "../src/issues/record";
import type { ApplyContext } from "../src/jobs/appliers";
import { ensureLead } from "../src/leads/lifecycle";
import { reevaluateRound, startReevaluationLoop } from "../src/reevaluation/loop";
import { requestReevaluation, requestReevaluations } from "../src/reevaluation/mark";
import { PASS_STEPS, type PassSteps, reevaluateCompany } from "../src/reevaluation/pass";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  captureLogs,
  captureRefresh,
  claimFor,
  completeJob,
  drainReevaluations,
  expectOneCurrentFit,
  heldTransaction,
  insertFit,
  lockWaits,
  resetDb,
  testDb,
  whileCompanyHeld,
} from "./helpers";

let db: Db;
let recorder: IssueRecorder;
const t = new Date("2026-12-01T10:00:00.000Z");
const at = (seconds: number) => new Date(t.getTime() + seconds * 1_000);
const ctx: ApplyContext = {
  logger: silentLogger,
  issues: { record: async () => {} },
  afterCommit: () => {},
};

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider"',
  test: { op: "exists" },
  effect: { points: 30 },
};

async function createCompany(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, row.id, t));
  return row;
}

async function createService() {
  const [row] = await db
    .insert(services)
    .values({
      slug: "mail",
      name: "Mail",
      pitch: "We move your mail.",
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

const mark = (companyId: string, now: Date, opts?: Parameters<typeof requestReevaluation>[3]) =>
  db.transaction((tx) => requestReevaluation(tx, companyId, now, opts));

async function markRow(companyId: string) {
  const [row] = await db.select().from(reevaluations).where(eq(reevaluations.companyId, companyId));
  if (!row) throw new Error("no mark");
  return row;
}

const pass = (companyId: string, now: Date, steps?: PassSteps) =>
  db.transaction(async (tx) => {
    await lockCompany(tx, companyId);
    await reevaluateCompany(tx, companyId, now, ctx, steps);
  });

const round = (now: Date, run?: typeof reevaluateCompany) =>
  reevaluateRound(db, now, { logger: silentLogger, issues: recorder }, run);

async function companyRow(id: string) {
  const [row] = await db.select().from(companies).where(eq(companies.id, id));
  if (!row) throw new Error("company gone");
  return row;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  recorder = issueRecorder(db, silentLogger, () => t);
});

describe("the mark and the pass", () => {
  test("a mark makes the company outstanding and one pass settles it", async () => {
    const loman = await createCompany();

    await mark(loman.id, t);
    expect(await markRow(loman.id)).toMatchObject({ requested: 1, done: 0, requestedAt: t });

    expect(await round(at(1))).toEqual({ passed: 1, failed: 0 });
    expect(await markRow(loman.id)).toMatchObject({ requested: 1, done: 1 });
    expect(await round(at(2))).toEqual({ passed: 0, failed: 0 });
  });

  test("a company that keeps landing while it is passed shows its wait from the last pass, not the first landing", async () => {
    const loman = await createCompany();
    await mark(loman.id, t, { merge: true });
    const landing: PassSteps = { ...PASS_STEPS, merge: () => mark(loman.id, at(1)) };

    await pass(loman.id, at(2), landing);

    expect(await markRow(loman.id)).toEqual(
      expect.objectContaining({ requested: 2, done: 1, requestedAt: at(2) }),
    );
  });

  test("a pass runs the merge step only when a merge mark landed since the last pass", async () => {
    const loman = await createCompany();
    let merges = 0;
    const counting: PassSteps = {
      ...PASS_STEPS,
      merge: async () => {
        merges += 1;
      },
    };

    await mark(loman.id, t);
    await pass(loman.id, at(1), counting);
    expect(merges).toBe(0);

    await mark(loman.id, at(2), { merge: true });
    await mark(loman.id, at(3));
    await pass(loman.id, at(4), counting);
    expect(merges).toBe(1);

    await mark(loman.id, at(5));
    await pass(loman.id, at(6), counting);
    expect(merges).toBe(1);
  });

  test("ten marks before a pass cost one pass", async () => {
    const loman = await createCompany();
    for (let i = 0; i < 10; i++) await mark(loman.id, at(i));

    expect(await drainReevaluations(db, at(20))).toBe(1);
    expect(await markRow(loman.id)).toMatchObject({ requested: 10, done: 10 });
  });

  test("a mark committed while a pass holds the mark row leaves one more pass", async () => {
    const loman = await createCompany();
    await mark(loman.id, t);
    const held = await heldTransaction(db, async (tx) => {
      await lockCompany(tx, loman.id);
      await reevaluateCompany(tx, loman.id, at(1), ctx);
    });

    const marking = mark(loman.id, at(2));
    await lockWaits(db, 1, marking);
    held.release();
    await held.done;
    await marking;

    expect(await markRow(loman.id)).toEqual(
      expect.objectContaining({ requested: 2, done: 1, requestedAt: at(2) }),
    );
    expect(await round(at(3))).toEqual({ passed: 1, failed: 0 });
    expect(await markRow(loman.id)).toMatchObject({ requested: 2, done: 2 });
  });

  test("a mark is logged at debug", async () => {
    const loman = await createCompany();
    const logs = captureLogs();

    await db.transaction((tx) =>
      requestReevaluation(tx, loman.id, t, { merge: true, logger: logs.logger }),
    );

    expect(logs.records()).toMatchObject([
      { level: 20, companyId: loman.id, merge: true, msg: "re-evaluation requested" },
    ]);
  });

  test("a mark commits while another transaction holds the company", async () => {
    const loman = await createCompany();

    await whileCompanyHeld(db, loman.id, () => mark(loman.id, t));

    expect(await markRow(loman.id)).toMatchObject({ requested: 1, done: 0 });
  });

  test("requested_at keeps the first landing while a company stays outstanding and moves on the next one after it settled", async () => {
    const loman = await createCompany();
    await mark(loman.id, t);
    await mark(loman.id, at(1));
    expect((await markRow(loman.id)).requestedAt).toEqual(t);

    await pass(loman.id, at(2));
    await mark(loman.id, at(3));

    expect((await markRow(loman.id)).requestedAt).toEqual(at(3));
  });

  test("an evidence mark moves last_enriched_at to the mark's time at the pass, never backwards", async () => {
    const loman = await createCompany();
    await mark(loman.id, t, { evidence: true });
    await mark(loman.id, at(1));
    expect((await companyRow(loman.id)).lastEnrichedAt).toBeNull();

    await pass(loman.id, at(2));
    expect((await companyRow(loman.id)).lastEnrichedAt).toEqual(t);

    await db
      .update(companies)
      .set({ lastEnrichedAt: at(20) })
      .where(eq(companies.id, loman.id));
    await mark(loman.id, at(10), { evidence: true });
    await pass(loman.id, at(11));
    expect((await companyRow(loman.id)).lastEnrichedAt).toEqual(at(20));
  });

  test("the pass adds first-seen rows for keys without one at the signal's observed_at and keeps existing ones", async () => {
    const loman = await createCompany();
    const signal = (key: string, observedAt: Date, step: "dns" | "http" = "dns") => ({
      companyId: loman.id,
      step,
      type: "mx_provider" as const,
      value: { provider: key },
      url: "https://loman.example",
      strength: "medium" as const,
      observedAt,
      key,
    });
    await db
      .insert(signals)
      .values([signal("seen", at(5)), signal("fresh", at(7)), signal("fresh", at(3), "http")]);
    await db.insert(signalFirstSeen).values({ companyId: loman.id, key: "seen", firstSeenAt: t });
    await mark(loman.id, at(8));

    await pass(loman.id, at(9));

    const seen = await db
      .select({ key: signalFirstSeen.key, at: signalFirstSeen.firstSeenAt })
      .from(signalFirstSeen)
      .where(eq(signalFirstSeen.companyId, loman.id))
      .orderBy(signalFirstSeen.key);
    expect(seen).toEqual([
      { key: "fresh", at: at(3) },
      { key: "seen", at: t },
    ]);
  });
});

describe("the merges in the pass", () => {
  test("a merge that throws records one Issue naming the company and the merge, and the posts merge, the rules and done still run", async () => {
    await createService();
    const loman = await createCompany();
    const post = {
      url: "https://loman.example/blog/1",
      title: "A post",
      text: "Text",
      publishedAt: at(-60).toISOString(),
      platform: "blog",
      companyFeed: true,
    };
    const finding = {
      kind: "team_size",
      value: { count: 12 },
      sources: [{ url: "https://www.wikidata.org/wiki/Q4242" }],
      jobId: null,
    };
    await db.transaction(async (tx) => {
      await putResult(tx, loman.id, "wikidata", { findings: [finding] }, null, t);
      await putResult(tx, loman.id, "feeds", { items: [post] }, null, t);
      await requestReevaluation(tx, loman.id, t, { merge: true });
    });
    await db.execute(sql`CREATE FUNCTION willy_test_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'facts merge broke'; END $$`);
    await db.execute(sql`CREATE TRIGGER willy_test_fault BEFORE INSERT ON signals
      FOR EACH ROW WHEN (NEW.step = 'facts') EXECUTE FUNCTION willy_test_fault()`);
    try {
      expect(await round(at(1))).toEqual({ passed: 1, failed: 0 });
    } finally {
      await db.execute(sql`DROP TRIGGER willy_test_fault ON signals`);
      await db.execute(sql`DROP FUNCTION willy_test_fault()`);
    }

    expect(await db.select().from(issues)).toMatchObject([
      { kind: "merge_failed", detail: { domain: "loman.example", merge: "facts" }, count: 1 },
    ]);
    const steps = await db
      .select({ step: signals.step, key: signals.key })
      .from(signals)
      .where(eq(signals.companyId, loman.id));
    expect(steps).toEqual([{ step: "posts", key: `post:${post.url}` }]);
    expect(
      await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman.id)),
    ).toHaveLength(1);
    expect(await markRow(loman.id)).toMatchObject({ requested: 1, done: 1 });
  });
});

describe("stale fits in the pass", () => {
  /** A company on its second merge with a current fit judged on `mergeSeq`. */
  async function fitted(mergeSeq: number | null) {
    const serviceId = await createService();
    const loman = await createCompany();
    await db.update(companies).set({ mergeSeq: 1 }).where(eq(companies.id, loman.id));
    const fit = await insertFit(db, { companyId: loman.id, serviceId, createdAt: t, mergeSeq });
    await mark(loman.id, t);
    return { loman, fit };
  }

  const staleOf = async (id: string) =>
    (await db.select({ staleAt: fits.staleAt }).from(fits).where(eq(fits.id, id)))[0]?.staleAt;

  test("a prospect's current fit judged on an older merge is marked stale once", async () => {
    const { loman, fit } = await fitted(0);

    await pass(loman.id, at(1));
    expect(await staleOf(fit.id)).toEqual(at(1));

    await mark(loman.id, at(2));
    await pass(loman.id, at(3));
    expect(await staleOf(fit.id)).toEqual(at(1));
  });

  test("a fit with no merge_seq is never marked", async () => {
    const { loman, fit } = await fitted(null);

    await pass(loman.id, at(1));

    expect(await staleOf(fit.id)).toBeNull();
  });

  test("a fit of a lead that is not a prospect is not marked", async () => {
    const { loman, fit } = await fitted(0);
    await db.update(leads).set({ status: "contacted" }).where(eq(leads.companyId, loman.id));

    await pass(loman.id, at(1));

    expect(await staleOf(fit.id)).toBeNull();
  });
});

describe("flags in the pass", () => {
  const MX: Signal = {
    step: "dns",
    type: "mx_provider",
    value: { provider: "Google" },
    url: "https://loman.example",
    strength: "medium",
    observedAt: "2026-12-01T08:00:00.000Z",
  };
  const MX_KEY = signalKey(MX);
  /** The key of a post retention already deleted, with its flag. */
  const GONE_KEY = "post:https://loman.example/blog/old";

  /** A company with an MX signal, flagged when `flag`, and a current fit citing MX and a deleted post whose snapshot lists `flagged`. */
  async function fitted(flagged: string[], flag: boolean) {
    const serviceId = await createService();
    const loman = await createCompany();
    await db.insert(signals).values({
      companyId: loman.id,
      step: MX.step,
      type: MX.type,
      value: MX.value,
      url: MX.url,
      strength: MX.strength,
      observedAt: new Date(MX.observedAt),
      key: MX_KEY,
    });
    if (flag) {
      await db
        .insert(signalFlags)
        .values({ companyId: loman.id, signalKey: MX_KEY, signalType: MX.type, createdAt: t });
    }
    const rationale = [{ text: "Google mail, and a post.", citationKeys: [MX_KEY, GONE_KEY] }];
    const fit = await insertFit(
      db,
      { companyId: loman.id, serviceId, rationale, createdAt: t, mergeSeq: 0 },
      { flagged },
    );
    await mark(loman.id, t);
    return { loman, serviceId, fit };
  }

  test("a pass copies a current fit whose snapshot misses a live flag on a key it cites, as signal_flagged", async () => {
    const { loman, serviceId, fit } = await fitted([], true);

    await drainReevaluations(db, at(1));

    const [copy, previous] = await expectOneCurrentFit(db, loman.id, serviceId);
    expect(previous?.id).toBe(fit.id);
    expect(copy).toMatchObject({ score: fit.score, mergeSeq: 0 });
    expect(copy?.createdAt).toEqual(at(1));
    expect(copy?.snapshot).toMatchObject({
      trigger: "signal_flagged",
      jobId: null,
      flagged: [MX_KEY],
    });
  });

  test("a pass copies a fit whose snapshot lists a key no longer flagged, as signal_unflagged", async () => {
    const { loman, serviceId } = await fitted([MX_KEY], false);

    await drainReevaluations(db, at(1));

    const [copy] = await expectOneCurrentFit(db, loman.id, serviceId);
    expect(copy?.snapshot).toMatchObject({ trigger: "signal_unflagged", flagged: [] });
  });

  test("a pass changes no fit whose snapshot already holds the live flags", async () => {
    const { loman, serviceId } = await fitted([MX_KEY], true);

    await drainReevaluations(db, at(1));

    expect(await expectOneCurrentFit(db, loman.id, serviceId)).toHaveLength(1);
  });

  test("a flag removed by retention stays in the copy's flagged set", async () => {
    const { loman, serviceId } = await fitted([GONE_KEY], true);

    await drainReevaluations(db, at(1));

    const [copy] = await expectOneCurrentFit(db, loman.id, serviceId);
    expect(copy?.snapshot.flagged.toSorted()).toEqual([GONE_KEY, MX_KEY].toSorted());
  });

  test("a pass leaves a fit alone whose only flagged key lost its signal and flag to retention", async () => {
    const { loman, serviceId } = await fitted([GONE_KEY], false);

    await drainReevaluations(db, at(1));

    expect(await expectOneCurrentFit(db, loman.id, serviceId)).toHaveLength(1);
  });

  test("a pass's flag copy of a fit it marks stale keeps the stale mark and merge_seq", async () => {
    const { loman, serviceId } = await fitted([], true);
    await db.update(companies).set({ mergeSeq: 1 }).where(eq(companies.id, loman.id));

    await drainReevaluations(db, at(1));

    const [copy, previous] = await expectOneCurrentFit(db, loman.id, serviceId);
    expect(previous?.staleAt).toEqual(at(1));
    expect(copy?.staleAt).toEqual(at(1));
    expect(copy?.mergeSeq).toBe(0);
    expect(copy?.snapshot.flagged).toEqual([MX_KEY]);
  });
});

describe("the loop", () => {
  const failingFor =
    (companyId: string): typeof reevaluateCompany =>
    async (tx, id, now, passCtx, steps) => {
      if (id === companyId) throw new Error("pass broke");
      await reevaluateCompany(tx, id, now, passCtx, steps);
    };

  test("a failing company waits out its backoff while others pass", async () => {
    const biff = await createCompany("biff.example");
    const loman = await createCompany("loman.example");
    await mark(biff.id, t);
    await mark(loman.id, t);

    expect(await round(t, failingFor(biff.id))).toEqual({ passed: 1, failed: 1 });

    expect(await markRow(biff.id)).toMatchObject({
      done: 0,
      attempts: 1,
      retryAt: at(30),
      lastError: "pass broke",
    });
    expect(await markRow(loman.id)).toMatchObject({ requested: 1, done: 1 });
    expect(await db.select().from(issues)).toMatchObject([
      { kind: "sweep:reevaluation", detail: { domain: "biff.example" }, count: 1 },
    ]);
    expect(await round(at(10))).toEqual({ passed: 0, failed: 0 });
    expect(await round(at(31))).toEqual({ passed: 1, failed: 0 });
    expect(await markRow(biff.id)).toMatchObject({ requested: 1, done: 1 });
  });

  test("backoff doubles to an hour", async () => {
    const biff = await createCompany("biff.example");
    await mark(biff.id, t);
    let now = t;
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await round(now, failingFor(biff.id));
      const { retryAt } = await markRow(biff.id);
      if (!retryAt) throw new Error("no retry");
      waits.push((retryAt.getTime() - now.getTime()) / 1_000);
      now = retryAt;
    }

    expect(waits).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600]);
    expect((await markRow(biff.id)).attempts).toBe(8);
  });

  test("a success clears attempts, retry_at and last_error", async () => {
    const biff = await createCompany("biff.example");
    await mark(biff.id, t);
    await round(t, failingFor(biff.id));

    await round(at(30));

    expect(await markRow(biff.id)).toMatchObject({
      done: 1,
      attempts: 0,
      retryAt: null,
      lastError: null,
    });
  });

  test("a failed pass leaves no backoff on a company an inline pass settled before the backoff was written", async () => {
    const loman = await createCompany();
    await mark(loman.id, t);
    let settle = () => {};
    const settling = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let rowHeld = () => {};
    const held = new Promise<void>((resolve) => {
      rowHeld = resolve;
    });
    // Holding the mark row parks the backoff; the same transaction then settles the company as an inline pass does.
    const inline = db.transaction(async (tx) => {
      await tx
        .select()
        .from(reevaluations)
        .where(eq(reevaluations.companyId, loman.id))
        .for("update");
      rowHeld();
      await settling;
      await lockCompany(tx, loman.id);
      await reevaluateCompany(tx, loman.id, at(1), ctx);
    });
    await held;
    const failing = round(at(1), failingFor(loman.id));
    await lockWaits(db, 1, failing);
    settle();
    await inline;

    expect(await failing).toEqual({ passed: 0, failed: 1 });
    expect(await markRow(loman.id)).toMatchObject({
      done: 1,
      attempts: 0,
      retryAt: null,
      lastError: null,
    });
    await mark(loman.id, at(2));
    expect(await round(at(3))).toEqual({ passed: 1, failed: 0 });
  });

  test("a company past a thousand failures still waits an hour", async () => {
    const biff = await createCompany("biff.example");
    await mark(biff.id, t);
    await db
      .update(reevaluations)
      .set({ attempts: 1_100 })
      .where(eq(reevaluations.companyId, biff.id));

    expect(await round(t, failingFor(biff.id))).toEqual({ passed: 0, failed: 1 });

    expect(await markRow(biff.id)).toEqual(
      expect.objectContaining({ attempts: 1_101, retryAt: at(3_600) }),
    );
  });

  test("a backoff that cannot be written does not stop the round", async () => {
    const biff = await createCompany("biff.example");
    const loman = await createCompany("loman.example");
    await mark(biff.id, t);
    await mark(loman.id, at(1));
    await db.execute(sql`CREATE FUNCTION willy_test_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'backoff write failed'; END $$`);
    await db.execute(sql`CREATE TRIGGER willy_test_fault BEFORE UPDATE ON reevaluations
      FOR EACH ROW WHEN (NEW.attempts > OLD.attempts) EXECUTE FUNCTION willy_test_fault()`);
    try {
      expect(await round(at(2), failingFor(biff.id))).toEqual({ passed: 1, failed: 1 });
    } finally {
      await db.execute(sql`DROP TRIGGER willy_test_fault ON reevaluations`);
      await db.execute(sql`DROP FUNCTION willy_test_fault()`);
    }

    expect(await markRow(biff.id)).toMatchObject({ done: 0, attempts: 0 });
    expect(await markRow(loman.id)).toMatchObject({ requested: 1, done: 1 });
    expect(await db.select({ kind: issues.kind }).from(issues)).toEqual([
      { kind: "sweep:reevaluation" },
    ]);
  });

  test("a held company is skipped and stays outstanding", async () => {
    const loman = await createCompany();
    await mark(loman.id, t);
    let result: unknown;

    await whileCompanyHeld(db, loman.id, async () => {
      result = await round(at(1));
    });

    expect(result).toEqual({ passed: 0, failed: 0 });
    expect(await markRow(loman.id)).toMatchObject({ requested: 1, done: 0 });
  });

  test("the loop drains outstanding companies and stops", async () => {
    const biff = await createCompany("biff.example");
    const loman = await createCompany("loman.example");
    await mark(biff.id, t);
    await mark(loman.id, t);
    const outstanding = async () =>
      (
        await db
          .select({ n: sql<number>`count(*)::int` })
          .from(reevaluations)
          .where(sql`${reevaluations.done} < ${reevaluations.requested}`)
      )[0]?.n;

    const loop = startReevaluationLoop(db, { now: () => at(1), idleMs: 10 });
    const deadline = Date.now() + 2_000;
    while ((await outstanding()) !== 0 && Date.now() < deadline) await Bun.sleep(10);
    await loop.stop();

    expect(await outstanding()).toBe(0);
    await mark(loman.id, at(2));
    await Bun.sleep(50);
    expect(await outstanding()).toBe(1);
  });
});

describe("held fits", () => {
  /** A prospect passing the mail rule, last checked for fits at `t`. */
  async function checkedProspect() {
    await createService();
    const loman = await createCompany();
    await db.insert(signals).values({
      companyId: loman.id,
      step: "dns",
      type: "mx_provider",
      value: { provider: "Google" },
      url: "https://loman.example",
      strength: "medium",
      observedAt: t,
      key: "mx_provider:google",
    });
    await db.update(leads).set({ fitsCheckedAt: t }).where(eq(leads.companyId, loman.id));
    return loman;
  }

  const fitsCheckedAt = async (companyId: string) =>
    (
      await db.select({ at: leads.fitsCheckedAt }).from(leads).where(eq(leads.companyId, companyId))
    )[0]?.at;

  test("a mark with holdFits leaves fits_at; one without sets it to requested", async () => {
    const loman = await createCompany();
    const biff = await createCompany("biff.example");

    await mark(biff.id, t, { holdFits: true });
    expect(await markRow(biff.id)).toMatchObject({ requested: 1, fitsAt: null });

    await mark(loman.id, t);
    expect(await markRow(loman.id)).toMatchObject({ requested: 1, fitsAt: 1 });
    await mark(loman.id, at(1), { holdFits: true, merge: true });
    expect(await markRow(loman.id)).toMatchObject({ requested: 2, mergeAt: 2, fitsAt: 1 });
    await mark(loman.id, at(2));
    expect(await markRow(loman.id)).toMatchObject({ requested: 3, fitsAt: 3 });
  });

  test("a pass caused only by a holdFits mark evaluates rules but marks no fit due", async () => {
    const loman = await checkedProspect();

    await mark(loman.id, at(1), { holdFits: true });
    expect(await drainReevaluations(db, at(2))).toBe(1);

    const results = await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman.id));
    expect(results.map((r) => [r.passed, r.evaluatedAt])).toEqual([[true, at(2)]]);
    expect(await fitsCheckedAt(loman.id)).toEqual(t);
  });

  test("the next evidence mark lets that pass mark fits", async () => {
    const loman = await checkedProspect();
    await mark(loman.id, at(1), { holdFits: true });
    await drainReevaluations(db, at(2));

    await mark(loman.id, at(3), { evidence: true });
    await drainReevaluations(db, at(4));

    expect(await fitsCheckedAt(loman.id)).toBeNull();
  });

  test("a held mark landing on an outstanding evidence mark keeps that pass's fits", async () => {
    const loman = await checkedProspect();
    await mark(loman.id, at(1), { evidence: true });
    await mark(loman.id, at(2), { holdFits: true });

    await drainReevaluations(db, at(3));

    expect(await fitsCheckedAt(loman.id)).toBeNull();
  });
});

describe("requestReevaluations", () => {
  test("requestReevaluations marks many companies in one statement, each like requestReevaluation", async () => {
    const [biff, happy, loman] = await Promise.all(
      ["biff.example", "happy.example", "loman.example"].map((d) => createCompany(d)),
    );
    if (!biff || !happy || !loman) throw new Error("companies not created");
    const twin = await createCompany("twin.example");
    await mark(loman.id, t, { evidence: true });
    await mark(twin.id, t, { evidence: true });

    await db.transaction((tx) =>
      requestReevaluations(tx, [loman.id, biff.id, loman.id], at(1), {
        merge: true,
        holdFits: true,
      }),
    );
    await mark(twin.id, at(1), { merge: true, holdFits: true });

    const { companyId: _, ...twinRow } = await markRow(twin.id);
    expect(await markRow(loman.id)).toEqual({ ...twinRow, companyId: loman.id });
    expect(await markRow(loman.id)).toMatchObject({
      requested: 2,
      requestedAt: t,
      evidenceAt: t,
      mergeAt: 2,
      fitsAt: 1,
    });
    expect(await markRow(biff.id)).toMatchObject({
      requested: 1,
      done: 0,
      requestedAt: at(1),
      evidenceAt: null,
      mergeAt: 1,
      fitsAt: null,
    });
    expect(
      await db.select().from(reevaluations).where(eq(reevaluations.companyId, happy.id)),
    ).toEqual([]);
  });

  test("an empty list marks nothing", async () => {
    await createCompany();

    await db.transaction((tx) => requestReevaluations(tx, [], t));

    expect(await db.select().from(reevaluations)).toEqual([]);
  });

  test("a batch mark commits while another transaction holds a company", async () => {
    const loman = await createCompany();
    const biff = await createCompany("biff.example");
    await mark(loman.id, t);

    await whileCompanyHeld(db, loman.id, () =>
      db.transaction((tx) => requestReevaluations(tx, [loman.id, biff.id], at(1))),
    );

    expect((await markRow(loman.id)).requested).toBe(2);
    expect((await markRow(biff.id)).requested).toBe(1);
  });

  test("a batch mark and a source run marking in domain order both commit", async () => {
    const [biff] = await db
      .insert(companies)
      .values({ id: "ffffffff-0000-4000-8000-000000000000", domain: "biff.example", name: "Biff" })
      .returning();
    const [loman] = await db
      .insert(companies)
      .values({
        id: "00000000-0000-4000-8000-000000000000",
        domain: "loman.example",
        name: "Loman",
      })
      .returning();
    if (!biff || !loman) throw new Error("companies not created");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let marked = () => {};
    const firstMarked = new Promise<void>((resolve) => {
      marked = resolve;
    });
    const run = db.transaction(async (tx) => {
      await requestReevaluation(tx, biff.id, t);
      marked();
      await gate;
      await requestReevaluation(tx, loman.id, t);
    });
    await firstMarked;

    const batch = db.transaction((tx) =>
      requestReevaluations(tx, [loman.id, biff.id], at(1), { holdFits: true }),
    );
    await lockWaits(db, 1, batch);
    release();
    await Promise.all([run, batch]);

    expect((await markRow(biff.id)).requested).toBe(2);
    expect((await markRow(loman.id)).requested).toBe(2);
  });
});

describe("a company named by its site", () => {
  const DOMAIN = "acme-tools.io";

  async function named(name: string) {
    const [row] = await db.insert(companies).values({ domain: DOMAIN, name }).returning();
    if (!row) throw new Error("company not created");
    return row;
  }

  /** Lands the company's crawl with this home page meta. */
  async function landCrawl(company: { id: string; domain: string }, siteMeta: SiteMeta) {
    const workerId = (await createWorkerToken(db, "w1")).id;
    const payload = { domain: company.domain, baseUrl: `https://${company.domain}/` };
    await db.transaction((tx) =>
      enqueueStep(tx, company, "enrich_pages", "enrich_pages", payload, t),
    );
    const [job] = await claimFor(db, workerId, [...JOBS.enrich_pages.requires], 20, 60, {
      now: t,
    });
    if (!job) throw new Error("crawl not claimed");
    const result = { signals: [], pages: [], links: { careers: [], github: [] }, siteMeta };
    expect(await completeJob(db, job, result, { now: t })).toBe("ok");
  }

  test("the pass renames a company still named by its domain", async () => {
    const acme = await named(DOMAIN);
    await landCrawl(acme, { orgName: "Acme Tools", siteName: "Acme", keywords: [] });
    const refresh = captureRefresh();
    try {
      await round(at(1));
    } finally {
      refresh.restore();
    }

    expect((await companyRow(acme.id)).name).toBe("Acme Tools");
    expect(refresh.messages.map((m) => m.subject)).toEqual(
      expect.arrayContaining([`refresh.card.${acme.id}`, `refresh.lead.${acme.id}`]),
    );
  });

  test("the pass keeps a name a source gave", async () => {
    const acme = await named("Acme");
    await landCrawl(acme, { orgName: "Acme Tools", keywords: [] });

    await round(at(1));

    expect((await companyRow(acme.id)).name).toBe("Acme");
  });

  test("og:site_name names it when the home page has no organization", async () => {
    const acme = await named(DOMAIN);
    await landCrawl(acme, { siteName: " Acme Tools ", keywords: [] });

    await round(at(1));

    expect((await companyRow(acme.id)).name).toBe("Acme Tools");
  });
});
