import { beforeEach, describe, expect, test } from "bun:test";
import {
  type FitSnapshot,
  type QualifyFitPayload,
  type Rule,
  type Service,
  type Signal,
  signalKey,
} from "@willy/shared";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { lockCompany } from "../src/companies/lock";
import { buildVersion } from "../src/config";
import type { Db } from "../src/db/client";
import {
  companies,
  feedbackEvents,
  fits,
  jobs,
  services,
  signalFirstSeen,
  signalFlags,
  signals,
} from "../src/db/schema";
import { sweepPosts } from "../src/enrich/retention";
import { setFlag } from "../src/leads/actions";
import { fitState } from "../src/leads/rank";
import { enqueueFit } from "../src/qualify/enqueue";
import { reflagFits } from "../src/qualify/reflag";
import { evaluateCompany } from "../src/rules/evaluate";
import { createWorkerToken } from "../src/workers/tokens";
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
  testDb,
  untilApplying,
} from "./helpers";

let db: Db;
const t = new Date("2026-12-01T10:00:00Z");
const MINUTE = 60_000;
const later = (minutes: number) => new Date(t.getTime() + minutes * MINUTE);
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};
const RAILS: Rule = {
  id: "rails",
  label: "Runs Rails",
  kind: "signal",
  filter: 's.type == "tech" && s.value.name == "Rails"',
  test: { op: "exists" },
  effect: { points: 10 },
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
const TECH: Signal = {
  step: "http",
  type: "tech",
  value: { name: "Rails" },
  url: "https://loman.example",
  strength: "weak",
  observedAt: "2026-12-01T08:30:00.000Z",
};
const HIRING: Signal = {
  step: "jobs",
  type: "job_post",
  value: { board: "lever", title: "Salesman", keywords: [] },
  url: "https://jobs.example/loman/1",
  strength: "medium",
  observedAt: "2026-11-20T08:00:00.000Z",
};
/** A post old enough for retention to delete a minute after `t`. */
const OLD_POST: Signal = {
  step: "posts",
  type: "post",
  value: { platform: "blog", title: "A post", role: "company" },
  url: "https://loman.example/blog/a-post",
  strength: "weak",
  observedAt: "2025-01-01T08:00:00.000Z",
};
const MX_KEY = signalKey(MX);
const TECH_KEY = signalKey(TECH);
const HIRING_KEY = signalKey(HIRING);

async function createService(slug: string, rules: Rule[] = [MX_GOOGLE, RAILS]) {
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
  };
  const [row] = await db
    .insert(services)
    .values({ ...input, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company with Google mail, Rails and a job post, evaluated against the active services. */
async function company(list: Signal[] = [MX, TECH, HIRING]) {
  const [row] = await db
    .insert(companies)
    .values({ domain: "loman.example", name: "Loman Brothers" })
    .returning();
  if (!row) throw new Error("company not created");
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
  await db.transaction((tx) => evaluateCompany(tx, row.id, later(-60)));
  return row.id;
}

/** Queues and leases the service's fit job at `now`; returns the leased job. */
async function leaseFit(companyId: string, serviceId: string, now: Date) {
  await db.transaction((tx) =>
    enqueueFit(tx, companyId, serviceId, now, { priority: 0, expedite: true, trigger: "first" }),
  );
  const { id: workerId } = await createWorkerToken(db, `llm-${crypto.randomUUID()}`);
  const [job] = await claimFor(db, workerId, LLM_CAPS, 1, 600, { now });
  if (!job) throw new Error("fit job not claimed");
  return job;
}

/** Completes a leased fit job at `now` with a fit citing the given signal keys. */
async function completeFit(
  job: { id: string; type: string; leaseToken: string; payload: unknown },
  now: Date,
  cites: string[] = [MX_KEY],
) {
  const payload = job.payload as QualifyFitPayload;
  const refs = payload.dossier.signals.filter((s) => cites.includes(s.key)).map((s) => s.ref);
  const output = {
    rationale: [{ text: "Runs on Google mail and Rails.", citations: refs }],
    disqualifiers: [],
    score: 80,
  };
  const outcome = await completeJob(db, job, { output }, { now });
  expect(outcome).toBe("ok");
}

/** Lands a fit of the service through its job at `now`. */
async function landFit(companyId: string, serviceId: string, now = t, cites = [MX_KEY]) {
  await completeFit(await leaseFit(companyId, serviceId, now), now, cites);
}

/** The service's fits, newest first by insertion. */
function history(companyId: string, serviceId: string) {
  return db
    .select()
    .from(fits)
    .where(and(eq(fits.companyId, companyId), eq(fits.serviceId, serviceId)))
    .orderBy(desc(fits.seq));
}

/** The stored snapshot text of a fit. */
async function snapshotText(fitId: string) {
  const [row] = await db
    .select({ text: sql<string>`${fits.snapshot}::text` })
    .from(fits)
    .where(eq(fits.id, fitId));
  return row?.text;
}

/** One current fit, first in the service's history, and no fit superseded before it was made. */
async function expectOrderedHistory(companyId: string, serviceId: string) {
  const rows = await history(companyId, serviceId);
  expect(rows.filter((r) => r.supersededAt === null).map((r) => r.id)).toEqual(
    rows.slice(0, 1).map((r) => r.id),
  );
  const inverted = await db
    .select({ id: fits.id })
    .from(fits)
    .where(
      and(
        eq(fits.companyId, companyId),
        isNotNull(fits.supersededAt),
        sql`${fits.supersededAt} < ${fits.createdAt}`,
      ),
    );
  expect(inverted).toEqual([]);
  const dates = rows.map((r) => r.createdAt.getTime());
  expect(dates).toEqual(dates.toSorted((a, b) => b - a));
  return rows;
}

function adjusted(fit: typeof fits.$inferSelect) {
  return fitState(
    fit,
    undefined,
    { active: true, priorityWeight: 1 },
    new Set(fit.snapshot.flagged),
  ).adjustedScore;
}

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("a flag writes a new fit snapshot", () => {
  test("flagging a cited signal supersedes the current fit with a copy whose snapshot is signal_flagged and lists the key", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const [old] = await history(c, web);
    if (!old) throw new Error("no fit");
    const oldText = await snapshotText(old.id);

    await setFlag(db, c, MX_KEY, true, later(1));

    const [copy, previous] = await history(c, web);
    expect(previous?.id).toBe(old.id);
    expect(previous?.supersededAt).toEqual(later(1));
    expect(await snapshotText(old.id)).toBe(oldText);
    expect(copy).toMatchObject({
      score: old.score,
      rationale: old.rationale,
      disqualifiers: old.disqualifiers,
      citations: old.citations,
      ratings: old.ratings,
      ruleScore: old.ruleScore,
      provider: old.provider,
      model: old.model,
      fragments: old.fragments,
      promptVersion: old.promptVersion,
      staleAt: null,
      supersededAt: null,
      createdAt: later(1),
    });
    const expected: FitSnapshot = {
      ...old.snapshot,
      trigger: "signal_flagged",
      jobId: null,
      apiBuild: buildVersion(),
      flagged: [MX_KEY],
    };
    expect(copy?.snapshot).toEqual(expected);
    expect(copy?.snapshot.dossier).toEqual(old.snapshot.dossier);
  });

  test("unflagging writes a signal_unflagged snapshot without the key", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web, t, [MX_KEY, TECH_KEY]);
    await setFlag(db, c, MX_KEY, true, later(1));
    await setFlag(db, c, TECH_KEY, true, later(2));

    await setFlag(db, c, MX_KEY, false, later(3));

    const rows = await history(c, web);
    expect(rows).toHaveLength(4);
    expect(rows[0]?.snapshot).toMatchObject({ trigger: "signal_unflagged", flagged: [TECH_KEY] });
  });

  test("flagging a rule-matched signal the fit does not cite writes a copy that lists it, and the adjusted score is unchanged", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const [old] = await history(c, web);
    if (!old) throw new Error("no fit");
    expect(old.snapshot.ruleResult?.matches.flatMap((m) => m.signalKeys)).toContain(TECH_KEY);

    await setFlag(db, c, TECH_KEY, true, later(1));

    const [copy] = await history(c, web);
    expect(copy?.id).not.toBe(old.id);
    expect(copy?.snapshot).toMatchObject({ trigger: "signal_flagged", flagged: [TECH_KEY] });
    if (!copy) throw new Error("no copy");
    expect(adjusted(copy)).toBe(adjusted(old));
  });

  test("a flag on a signal neither cited nor in the fit's rule result writes no fit", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);

    await setFlag(db, c, HIRING_KEY, true, later(1));

    const rows = await history(c, web);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.supersededAt).toBeNull();
  });

  test("a signal used by fits of two services writes one new fit for each", async () => {
    const web = await createService("web");
    const mail = await createService("mail", [MX_GOOGLE]);
    const c = await company();
    await landFit(c, web);
    await landFit(c, mail, later(1));

    await setFlag(db, c, MX_KEY, true, later(2));

    for (const service of [web, mail]) {
      const rows = await expectOrderedHistory(c, service);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.snapshot).toMatchObject({ trigger: "signal_flagged", flagged: [MX_KEY] });
    }
  });

  test("flagging twice changes nothing the second time", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    await setFlag(db, c, MX_KEY, true, later(1));
    const before = await history(c, web);

    await setFlag(db, c, MX_KEY, true, later(2));

    expect(await history(c, web)).toEqual(before);
  });

  test("flagging a signal of a v1 fit writes a v1 copy, and of a v2 fit a v2 copy with the same prompt", async () => {
    const web = await createService("web");
    const mail = await createService("mail");
    const c = await company();
    await landFit(c, web);
    await insertFit(
      db,
      {
        companyId: c,
        serviceId: mail,
        rationale: [{ text: "Runs on Google mail", citationKeys: [MX_KEY] }],
        createdAt: t,
      },
      { version: 1 },
    );

    await setFlag(db, c, MX_KEY, true, later(1));

    const [webCopy, webOld] = await history(c, web);
    const [mailCopy, mailOld] = await history(c, mail);
    if (webOld?.snapshot.version !== 2) throw new Error("the landed fit is not version 2");
    expect(webCopy?.snapshot).toMatchObject({
      version: 2,
      trigger: "signal_flagged",
      prompt: webOld.snapshot.prompt,
      llm: webOld.snapshot.llm,
    });
    expect(mailOld?.snapshot.version).toBe(1);
    expect(mailCopy?.snapshot).toMatchObject({ version: 1, trigger: "signal_flagged" });
    expect(mailCopy?.snapshot).not.toHaveProperty("prompt");
  });

  test("a stale fit stays stale in its copy", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    await db
      .update(fits)
      .set({ staleAt: later(1) })
      .where(eq(fits.companyId, c));

    await setFlag(db, c, MX_KEY, true, later(2));

    const [copy] = await history(c, web);
    expect(copy?.staleAt).toEqual(later(1));
    expect(copy?.snapshot.trigger).toBe("signal_flagged");
  });

  test("a flag's copy keeps the fit's merge_seq", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    await db.update(fits).set({ mergeSeq: 4 }).where(eq(fits.companyId, c));

    await setFlag(db, c, MX_KEY, true, later(2));

    const [copy, original] = await history(c, web);
    expect(copy?.snapshot.trigger).toBe("signal_flagged");
    expect([copy?.mergeSeq, original?.mergeSeq]).toEqual([4, 4]);
  });

  test("no fit job is queued by a flag", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const before = await db.select({ id: jobs.id, status: jobs.status }).from(jobs);

    await setFlag(db, c, TECH_KEY, true, later(1));
    await setFlag(db, c, TECH_KEY, false, later(2));

    expect(await db.select({ id: jobs.id, status: jobs.status }).from(jobs)).toEqual(before);
    expect(await history(c, web)).toHaveLength(3);
  });

  test("unflagging a flag that retention removed writes a signal_unflagged copy without it", async () => {
    const web = await createService("web");
    const post = OLD_POST;
    const postKey = signalKey(post);
    const c = await company([MX, TECH, post]);
    await landFit(c, web, t, [MX_KEY, postKey]);
    await setFlag(db, c, postKey, true, later(1));
    expect(await sweepPosts(db, later(2))).toBe(1);

    await setFlag(db, c, postKey, false, later(3));

    const rows = await expectOrderedHistory(c, web);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.snapshot).toMatchObject({ trigger: "signal_unflagged", flagged: [] });
    const events = await db.select().from(feedbackEvents).where(eq(feedbackEvents.companyId, c));
    expect(events.map((e) => e.kind).toSorted()).toEqual(["flag", "unflag"]);
  });

  test("unflagging a key no flag row or current fit holds writes nothing", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);

    await setFlag(db, c, MX_KEY, false, later(1));

    expect(await history(c, web)).toHaveLength(1);
    expect(await db.select().from(feedbackEvents).where(eq(feedbackEvents.companyId, c))).toEqual(
      [],
    );
  });

  test("a flag whose row post retention removed stays in later copies", async () => {
    const web = await createService("web");
    const post = OLD_POST;
    const postKey = signalKey(post);
    const c = await company([MX, TECH, post]);
    await landFit(c, web, t, [MX_KEY, postKey]);
    await setFlag(db, c, postKey, true, later(1));

    expect(await sweepPosts(db, later(2))).toBe(1);
    expect(await db.select().from(signalFlags).where(eq(signalFlags.companyId, c))).toEqual([]);
    await setFlag(db, c, MX_KEY, true, later(3));

    const [copy] = await history(c, web);
    expect(copy?.snapshot.flagged.toSorted()).toEqual([MX_KEY, postKey].toSorted());
  });
});

describe("flags racing fits", () => {
  test("a fit job leased across a flag lands as the current fit with the flag in its snapshot", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const job = await leaseFit(c, web, later(1));

    await setFlag(db, c, MX_KEY, true, later(2));
    await completeFit(job, later(3));

    const rows = await expectOrderedHistory(c, web);
    expect(rows.map((r) => r.snapshot.trigger)).toEqual(["first", "signal_flagged", "first"]);
    expect(rows[0]?.snapshot.jobId).toBe(job.id);
    expect(rows[0]?.snapshot.flagged).toEqual([MX_KEY]);
  });

  test("a fit judged on an older merge landing after a flag's copy is stale after the pass, never before its own creation", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const job = await leaseFit(c, web, later(1));
    await setFlag(db, c, MX_KEY, true, later(3));
    await db
      .update(companies)
      .set({ mergeSeq: sql`${companies.mergeSeq} + 1` })
      .where(eq(companies.id, c));

    await completeFit(job, later(2));
    await drainReevaluations(db, later(4));

    const [current] = await expectOrderedHistory(c, web);
    expect(current?.snapshot.jobId).toBe(job.id);
    expect(current?.createdAt).toEqual(later(3));
    expect(current?.staleAt).toEqual(later(4));
  });

  test("a fit completing while a flag holds the company lock waits on the fit row, not the company, and ends as the current fit after the flag's copy", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const job = await leaseFit(c, web, later(1));
    const flag = await heldTransaction(db, async (tx) => {
      await lockCompany(tx, c);
      await tx.insert(signalFlags).values({
        companyId: c,
        signalKey: MX_KEY,
        signalType: "mx_provider",
        createdAt: later(3),
      });
      await reflagFits(tx, c, MX_KEY, true, later(3), buildVersion());
    });

    const completion = completeFit(job, later(2));
    let waiters: string[] = [];
    try {
      await lockWaits(db, 1, completion);
      waiters = await lockWaiters(db);
    } finally {
      flag.release();
    }
    await flag.done;
    await completion;

    expect(waiters).toEqual([expect.stringMatching(/^update "fits"/)]);

    const rows = await expectOrderedHistory(c, web);
    expect(rows.map((r) => r.snapshot.trigger)).toEqual(["first", "signal_flagged", "first"]);
    expect(rows[0]?.snapshot.jobId).toBe(job.id);
    expect(rows[0]?.snapshot.flagged).toEqual([MX_KEY]);
    expect(rows[0]?.createdAt).toEqual(later(3));
    expect(rows[1]?.supersededAt).toEqual(later(3));
  });

  test("a fit completing while a flag copies its predecessor supersedes the copy", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const job = await leaseFit(c, web, later(1));
    const flag = await heldTransaction(db, async (tx) => {
      await lockCompany(tx, c);
      await tx.insert(signalFlags).values({
        companyId: c,
        signalKey: MX_KEY,
        signalType: "mx_provider",
        createdAt: later(2),
      });
      await reflagFits(tx, c, MX_KEY, true, later(2), buildVersion());
    });

    const completion = completeFit(job, later(3));
    try {
      await lockWaits(db, 1, completion);
    } finally {
      flag.release();
    }
    await flag.done;
    await completion;

    const rows = await expectOrderedHistory(c, web);
    expect(rows.map((r) => r.snapshot.trigger)).toEqual(["first", "signal_flagged", "first"]);
    expect(rows[0]?.snapshot).toMatchObject({ jobId: job.id, flagged: [MX_KEY] });
    expect(rows[1]?.snapshot.flagged).toEqual([MX_KEY]);
    expect(rows[1]?.supersededAt).toEqual(later(3));
  });

  test("a flag while a fit completion holds the predecessor copies the new fit", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const job = await leaseFit(c, web, later(1));
    let applied = () => {};
    const applying = new Promise<void>((resolve) => {
      applied = resolve;
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const payload = job.payload as QualifyFitPayload;
    const refs = payload.dossier.signals.filter((s) => s.key === MX_KEY).map((s) => s.ref);
    const output = {
      rationale: [{ text: "Runs on Google mail.", citations: refs }],
      disqualifiers: [],
      score: 90,
    };
    const completion = completeJob(
      db,
      job,
      { output },
      {
        now: later(2),
        afterApply: async () => {
          applied();
          await gate;
        },
      },
    );
    let flagging: Promise<void> | undefined;
    try {
      await untilApplying(applying, completion);
      flagging = setFlag(db, c, MX_KEY, true, later(3));
      await lockWaits(db, 1, flagging);
    } finally {
      release();
    }
    expect(await completion).toBe("ok");
    await flagging;

    const rows = await expectOrderedHistory(c, web);
    expect(rows.map((r) => r.snapshot.trigger)).toEqual(["signal_flagged", "first", "first"]);
    expect(rows[1]?.snapshot.jobId).toBe(job.id);
    expect(rows[0]).toMatchObject({ score: 90, supersededAt: null });
    expect(rows[0]?.snapshot.flagged).toEqual([MX_KEY]);
    expect(rows[1]?.snapshot.flagged).toEqual([]);
  });

  test("a flag committed between a fit completion's flag read and its insert is in the current fit after the pass", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web);
    const [previous] = await history(c, web);
    if (!previous) throw new Error("no fit");
    const job = await leaseFit(c, web, later(1));
    const holder = await heldTransaction(db, (tx) =>
      tx.select().from(fits).where(eq(fits.id, previous.id)).for("update"),
    );

    const completion = completeFit(job, later(2), [HIRING_KEY]);
    try {
      await lockWaits(db, 1, completion);
      await setFlag(db, c, HIRING_KEY, true, later(3));
    } finally {
      holder.release();
    }
    await holder.done;
    await completion;
    expect((await history(c, web))[0]?.snapshot).toMatchObject({ jobId: job.id, flagged: [] });

    await drainReevaluations(db, later(4));

    const rows = await expectOrderedHistory(c, web);
    expect(rows.map((r) => r.snapshot.trigger)).toEqual(["signal_flagged", "first", "first"]);
    expect(rows[0]?.snapshot.flagged).toEqual([HIRING_KEY]);
    expect(rows[1]?.snapshot.jobId).toBe(job.id);
  });

  test("two flags on different signals of one fit, sent at once, end with one current fit listing both", async () => {
    const web = await createService("web");
    const c = await company();
    await landFit(c, web, t, [MX_KEY, TECH_KEY]);

    await Promise.all([
      setFlag(db, c, MX_KEY, true, later(1)),
      setFlag(db, c, TECH_KEY, true, later(1)),
    ]);

    const rows = await expectOrderedHistory(c, web);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.snapshot.flagged.toSorted()).toEqual([MX_KEY, TECH_KEY].toSorted());
  });
});
