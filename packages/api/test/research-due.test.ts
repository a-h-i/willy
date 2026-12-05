import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type Rule, type Signal, signalKey } from "@willy/shared";
import { and, asc, eq } from "drizzle-orm";
import { startFirstPass } from "../src/companies/first-pass";
import type { Db } from "../src/db/client";
import {
  companies,
  companyResearch,
  flowRuns,
  jobs,
  leads,
  services,
  signalFirstSeen,
  signals,
} from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { ensureLead } from "../src/leads/lifecycle";
import { refreshProspects } from "../src/leads/refresh-prospects";
import { HIGH_PRIORITY } from "../src/qualify/enqueue";
import { markFitsDue, sweepSettledFits } from "../src/qualify/sweep";
import { researchPass } from "../src/research/pass";
import { evaluateCompany } from "../src/rules/evaluate";
import { runSweeps } from "../src/scheduler";
import { putLlmSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  resetDb,
  sessionFor,
  testDb,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-04T10:00:00Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const at = (offsetMs: number) => new Date(t.getTime() + offsetMs);

const MODEL = { provider: "deepseek", model: "deepseek-flash" } as const;
const SEARCH = "llm:deepseek:deepseek-flash:search";
const RESEARCH_CAPS = [SEARCH, "job:research"];
const PLAIN = "llm:deepseek:deepseek-flash";
const TRAITS_CAPS = [PLAIN, "job:traits"];

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const NO_GOOGLE: Rule = { ...MX_GOOGLE, id: "no-google", effect: { disqualify: true } };

const NO_LLM: Rule = {
  id: "no-llm",
  label: "Does not use LLM APIs",
  kind: "fact",
  expr: 'company.usesLlmApis != "yes"',
  effect: { disqualify: true },
};

const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  evidence: "MX 1 aspmx.l.google.example",
  observedAt: "2026-12-04T07:00:00.000Z",
};

const BRIEF = {
  text: "## Company\nLoman calls GPT [w1].",
  sources: [
    { n: 1, url: "https://loman.example/ai", title: "AI", citedText: "Loman calls GPT [w1]." },
  ],
  usage: { promptTokens: 1200, completionTokens: 300, serverToolUse: { web_search: 2 } },
  seconds: 40,
};

const TRAITS_OUTPUT = {
  usesLlmApis: { value: "yes", sources: [1], reason: "The AI page says it calls GPT." },
};

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
});

async function service(rules: Rule[] = [MX_GOOGLE]) {
  const [row] = await db
    .insert(services)
    .values({
      slug: "cloud",
      name: "Cloud",
      pitch: "We run your cloud.",
      rules,
      llmThreshold: 25,
      active: true,
      activatedAt: ACTIVATED_AT,
    })
    .returning();
  if (!row) throw new Error("service not created");
  return row;
}

/** A settled prospect with a Google MX signal, a finished facts run and evaluated rules. */
async function prospect(domain = "loman.example", opts = { facts: true, evaluated: true }) {
  const [company] = await db
    .insert(companies)
    .values({ domain, name: domain, lastEnrichedAt: at(-2 * HOUR_MS) })
    .returning();
  if (!company) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, company.id, at(-2 * HOUR_MS)));
  const key = signalKey(MX);
  await db.insert(signals).values({
    companyId: company.id,
    step: MX.step,
    type: MX.type,
    value: MX.value,
    url: `https://${domain}`,
    strength: MX.strength,
    evidence: MX.evidence ?? null,
    observedAt: new Date(MX.observedAt),
    key,
  });
  await db
    .insert(signalFirstSeen)
    .values({ companyId: company.id, key, firstSeenAt: new Date(MX.observedAt) });
  if (opts.facts) await factsDone(db, company.id, at(-2 * HOUR_MS));
  if (opts.evaluated) {
    await db.transaction((tx) => evaluateCompany(tx, company.id, at(-2 * HOUR_MS)));
    await drainReevaluations(db, at(-2 * HOUR_MS));
  }
  return company;
}

const researchOn = (model: { provider: "deepseek"; model: string } = MODEL) =>
  putLlmSettings(db, { research: model }, at(-3 * HOUR_MS));

/** A worker session offering `capabilities`, by default the research model's search and plain capabilities. */
const offer = (now: Date, capabilities: string[] = [SEARCH, PLAIN]) =>
  sessionFor(db, workerId, capabilities as never, { now });

const sweep = (now: Date) => sweepSettledFits(db, now);

const jobsOf = (type: "research" | "traits" | "qualify_fit") =>
  db.select().from(jobs).where(eq(jobs.type, type)).orderBy(asc(jobs.createdAt));

const rowsOf = (companyId: string) =>
  db
    .select()
    .from(companyResearch)
    .where(eq(companyResearch.companyId, companyId))
    .orderBy(asc(companyResearch.finishedAt));

/** A research attempt of the company finished at `finishedAt`. */
const attempt = (
  companyId: string,
  status: "done" | "failed",
  finishedAt: Date,
  expiresAt?: Date,
) => ({
  companyId,
  status,
  reason: status === "failed" ? "deepseek research timed out" : null,
  provider: "deepseek",
  model: "deepseek-flash",
  brief: status === "done" ? "## Company\nLoman." : null,
  createdAt: finishedAt,
  finishedAt,
  expiresAt: status === "done" ? (expiresAt ?? new Date(finishedAt.getTime() + 30 * DAY_MS)) : null,
});

async function claim(capabilities: string[], now: Date) {
  const [job] = await claimFor(db, workerId, capabilities as never, 1, 60, { now });
  if (!job) throw new Error(`no job claimed for ${capabilities.join(",")}`);
  return job;
}

async function landResearch(now: Date) {
  const job = await claim(RESEARCH_CAPS, now);
  expect(await completeJob(db, job, BRIEF, { now })).toBe("ok");
  await drainReevaluations(db, now);
}

async function landTraits(now: Date) {
  const job = await claim(TRAITS_CAPS, now);
  expect(await completeJob(db, job, { output: TRAITS_OUTPUT }, { now })).toBe("ok");
  await drainReevaluations(db, now);
}

const fitsCheckedAt = async (companyId: string) =>
  (await db.select().from(leads).where(eq(leads.companyId, companyId)))[0]?.fitsCheckedAt ?? null;

describe("research due in the sweep", () => {
  test("with research off nothing is queued and no row is written", async () => {
    await service();
    const loman = await prospect();

    expect(await sweep(t)).toBe(1);

    expect(await jobsOf("research")).toHaveLength(0);
    expect(await rowsOf(loman.id)).toHaveLength(0);
  });

  test("a settled prospect is researched before its fits", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await db.transaction((tx) => startFirstPass(tx, loman.id, at(-2 * HOUR_MS)));

    expect(await sweep(t)).toBe(0);

    const [job, ...rest] = await jobsOf("research");
    expect(rest).toHaveLength(0);
    expect(job?.priority).toBe(HIGH_PRIORITY);
    expect(JOBS.research.payload.parse(job?.payload).holdsFits).toBe(true);
    expect(await jobsOf("qualify_fit")).toHaveLength(0);

    expect(await sweep(at(MINUTE_MS))).toBe(0);
    expect(await sweep(at(2 * HOUR_MS))).toBe(0);
    expect(await jobsOf("research")).toHaveLength(1);
    expect(await jobsOf("qualify_fit")).toHaveLength(0);
  });

  test("fits wait while traits run, then queue", async () => {
    await service();
    await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    await landResearch(at(MINUTE_MS));

    expect(await jobsOf("traits")).toHaveLength(1);
    expect(await sweep(at(2 * MINUTE_MS))).toBe(0);
    expect(await sweep(at(2 * HOUR_MS))).toBe(0);

    await landTraits(at(2 * HOUR_MS + MINUTE_MS));
    expect(await sweep(at(2 * HOUR_MS + 2 * MINUTE_MS))).toBe(1);
    const [fit] = await jobsOf("qualify_fit");
    expect(JOBS.qualify_fit.payload.parse(fit?.payload).research).toMatchObject({
      state: "done",
    });
  });

  test("traits on a model no worker offers are not queued and the fits go ahead", async () => {
    await service();
    await prospect();
    await researchOn();
    await putLlmSettings(
      db,
      { traits: { provider: "anthropic", model: "claude-sonnet-5-5" } },
      at(-3 * HOUR_MS),
    );
    await offer(t);
    await sweep(t);
    await landResearch(at(MINUTE_MS));

    expect(await jobsOf("traits")).toHaveLength(0);
    expect(await sweep(at(2 * MINUTE_MS))).toBe(1);
    expect(await jobsOf("traits")).toHaveLength(0);
    const [fit] = await jobsOf("qualify_fit");
    expect(JOBS.qualify_fit.payload.parse(fit?.payload).research).toMatchObject({
      state: "done",
    });
  });

  test("a company every service disqualifies on non-trait rules is skipped", async () => {
    await service([MX_GOOGLE, NO_GOOGLE]);
    const loman = await prospect();
    await researchOn();
    await offer(t);

    expect(await sweep(t)).toBe(0);

    expect(await jobsOf("research")).toHaveLength(0);
    expect(await rowsOf(loman.id)).toMatchObject([{ status: "skipped", reason: "disqualified" }]);
    expect(await fitsCheckedAt(loman.id)).toEqual(t);
  });

  test("a disqualifier that reads a trait does not skip research", async () => {
    await service([MX_GOOGLE, NO_LLM]);
    await prospect();
    await researchOn();
    await offer(t);

    await sweep(t);

    expect(await jobsOf("research")).toHaveLength(1);
  });

  test("a skipped company is researched once the disqualifier stops matching", async () => {
    const cloud = await service([MX_GOOGLE, NO_GOOGLE]);
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    expect(await jobsOf("research")).toHaveLength(0);

    await db
      .update(services)
      .set({ rules: [MX_GOOGLE], updatedAt: at(MINUTE_MS) })
      .where(eq(services.id, cloud.id));
    await db.transaction((tx) => evaluateCompany(tx, loman.id, at(MINUTE_MS)));
    await sweep(at(2 * MINUTE_MS));

    expect(await jobsOf("research")).toHaveLength(1);
  });

  test("no worker offering the model writes a no_worker skip, then research queues once one does", async () => {
    await service();
    const loman = await prospect();
    await researchOn();

    expect(await sweep(t)).toBe(1);
    await db.transaction((tx) => markFitsDue(tx, loman.id));
    await sweep(at(MINUTE_MS));

    expect(await rowsOf(loman.id)).toMatchObject([{ status: "skipped", reason: "no_worker" }]);
    expect(await jobsOf("research")).toHaveLength(0);

    await offer(at(HOUR_MS));
    await db.transaction((tx) => markFitsDue(tx, loman.id));
    await sweep(at(HOUR_MS + MINUTE_MS));

    const [job] = await jobsOf("research");
    expect(JOBS.research.payload.parse(job?.payload).holdsFits).toBe(true);
  });
});

describe("research ended by the hourly pass", () => {
  test("research queued for 24 hours is ended as no worker and releases the fits", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    const [queued] = await jobsOf("research");

    expect((await researchPass(db, at(DAY_MS))).ended).toBe(1);

    const [ended] = await jobsOf("research");
    expect(ended).toMatchObject({ status: "done", result: null });
    expect(await rowsOf(loman.id)).toMatchObject([
      { status: "skipped", reason: "no_worker", jobId: queued?.id },
    ]);
    expect(await sweep(at(DAY_MS + MINUTE_MS))).toBe(1);
    expect(await jobsOf("research")).toHaveLength(1);
  });

  test("a paused provider does not loop research", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    await researchPass(db, at(DAY_MS));

    await offer(at(DAY_MS));
    expect(await sweep(at(DAY_MS + MINUTE_MS))).toBe(1);
    expect(await jobsOf("research")).toHaveLength(1);

    await offer(at(2 * DAY_MS + MINUTE_MS));
    expect((await researchPass(db, at(2 * DAY_MS + MINUTE_MS))).queued).toBe(1);
    const [, again] = await jobsOf("research");
    expect(again?.status).toBe("queued");
    expect(JOBS.research.payload.parse(again?.payload).holdsFits).toBe(false);

    await db.transaction((tx) => markFitsDue(tx, loman.id));
    await sweep(at(2 * DAY_MS + 2 * MINUTE_MS));
    expect(await fitsCheckedAt(loman.id)).toEqual(at(2 * DAY_MS + 2 * MINUTE_MS));
  });

  test("a traits job queued for 24 hours is ended and releases the fits", async () => {
    await service();
    await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    await landResearch(at(MINUTE_MS));

    await researchPass(db, at(DAY_MS + MINUTE_MS));

    expect(await jobsOf("traits")).toMatchObject([{ status: "done", result: null }]);
    expect(await sweep(at(DAY_MS + 2 * MINUTE_MS))).toBe(1);
    const [fit] = await jobsOf("qualify_fit");
    expect(JOBS.qualify_fit.payload.parse(fit?.payload).research).toMatchObject({
      state: "done",
    });
    expect(await jobsOf("traits")).toHaveLength(1);
  });

  test("traits ended unclaimed are queued again a day later, once", async () => {
    await service();
    await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    await landResearch(at(MINUTE_MS));
    await researchPass(db, at(DAY_MS + MINUTE_MS));
    expect(await jobsOf("traits")).toMatchObject([{ status: "done", result: null }]);

    await offer(at(DAY_MS + 2 * MINUTE_MS));
    expect((await researchPass(db, at(DAY_MS + 2 * MINUTE_MS))).queued).toBe(0);
    await offer(at(2 * DAY_MS + 2 * MINUTE_MS));
    expect((await researchPass(db, at(2 * DAY_MS + 2 * MINUTE_MS))).queued).toBe(1);
    expect((await researchPass(db, at(2 * DAY_MS + 3 * MINUTE_MS))).queued).toBe(0);
    expect(await jobsOf("traits")).toHaveLength(2);
  });

  test("traits ended by a settings save are queued again a day later", async () => {
    await service();
    await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    await landResearch(at(MINUTE_MS));
    await putLlmSettings(db, { research: null }, at(2 * MINUTE_MS));
    await putLlmSettings(db, { research: MODEL }, at(3 * MINUTE_MS));
    expect(await jobsOf("traits")).toMatchObject([{ status: "done", result: null }]);

    await offer(at(DAY_MS + 4 * MINUTE_MS));
    expect((await researchPass(db, at(DAY_MS + 4 * MINUTE_MS))).queued).toBe(1);
    expect(await jobsOf("traits")).toHaveLength(2);
  });

  test("a brief whose traits model no worker offers does not take a research slot in the pass", async () => {
    await service();
    const loman = await prospect();
    const howard = await prospect("howard.example");
    await researchOn();
    await putLlmSettings(
      db,
      { traits: { provider: "anthropic", model: "claude-sonnet-5-5" } },
      at(-3 * HOUR_MS),
    );
    await db.insert(companyResearch).values(attempt(loman.id, "done", at(-2 * DAY_MS)));
    await db.insert(companyResearch).values(attempt(howard.id, "failed", at(-DAY_MS - HOUR_MS)));
    await offer(t);

    expect((await researchPass(db, t, 1)).queued).toBe(1);

    expect(await jobsOf("traits")).toHaveLength(0);
    expect(await jobsOf("research")).toMatchObject([{ companyId: howard.id }]);
  });

  test("traits are queued again for a brief whose traits never landed", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await db.insert(companyResearch).values(attempt(loman.id, "done", at(-HOUR_MS)));
    await offer(t);

    expect((await researchPass(db, t)).queued).toBe(1);

    expect(await jobsOf("traits")).toHaveLength(1);
    expect(await jobsOf("research")).toHaveLength(0);
  });
});

describe("when research is due again", () => {
  test("failed research retries after a day and stops after three retries", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await db.insert(companyResearch).values(attempt(loman.id, "failed", t));

    await offer(at(23 * HOUR_MS));
    expect((await researchPass(db, at(23 * HOUR_MS))).queued).toBe(0);
    await offer(at(DAY_MS));
    expect((await researchPass(db, at(DAY_MS))).queued).toBe(1);

    await db.delete(jobs);
    await db
      .insert(companyResearch)
      .values([1, 2, 3].map((d) => attempt(loman.id, "failed", at(d * DAY_MS))));
    await offer(at(5 * DAY_MS));
    expect((await researchPass(db, at(5 * DAY_MS))).queued).toBe(0);

    await db
      .update(flowRuns)
      .set({ startedAt: at(4 * DAY_MS) })
      .where(eq(flowRuns.companyId, loman.id));
    expect((await researchPass(db, at(5 * DAY_MS))).queued).toBe(1);
  });

  test("four failures and a prune do not reopen the retries", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await db
      .insert(companyResearch)
      .values([
        attempt(loman.id, "failed", at(-5 * HOUR_MS)),
        attempt(loman.id, "failed", at(-4 * HOUR_MS)),
        ...[1, 2, 3, 4].map((h) => attempt(loman.id, "failed", at(h * HOUR_MS))),
      ]);
    await offer(at(5 * DAY_MS));

    const passed = await researchPass(db, at(5 * DAY_MS));
    expect(passed).toMatchObject({ queued: 0, pruned: 2 });
    expect(await rowsOf(loman.id)).toHaveLength(4);

    await sweep(at(5 * DAY_MS + MINUTE_MS));
    expect(await jobsOf("research")).toHaveLength(0);
  });

  test("skips beyond the last three are pruned inside the retry window", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await db.insert(companyResearch).values(
      [1, 2, 3, 4, 5].map((h) => ({
        ...attempt(loman.id, "failed", at(h * HOUR_MS)),
        status: "skipped" as const,
        reason: "no_worker" as const,
      })),
    );

    await researchPass(db, at(DAY_MS));

    expect(await rowsOf(loman.id)).toHaveLength(3);
  });

  test("an expired brief is researched again", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await db
      .insert(companyResearch)
      .values(attempt(loman.id, "done", at(-31 * DAY_MS), at(-MINUTE_MS)));
    await offer(t);

    expect((await researchPass(db, t)).queued).toBe(1);
    expect(await jobsOf("research")).toHaveLength(1);
  });

  test("the hourly pass researches existing prospects oldest first, 200 at a time", async () => {
    await service();
    const loman = await prospect("loman.example");
    const howard = await prospect("howard.example");
    const charley = await prospect("charley.example");
    await researchOn();
    await db
      .insert(companyResearch)
      .values([
        attempt(howard.id, "done", at(-40 * DAY_MS), at(-10 * DAY_MS)),
        attempt(charley.id, "done", at(-31 * DAY_MS), at(-DAY_MS)),
      ]);
    await offer(t);

    expect((await researchPass(db, t, 2)).queued).toBe(2);

    const queued = await jobsOf("research");
    expect(queued.map((j) => j.companyId).sort()).toEqual([loman.id, howard.id].sort());
    expect(queued.map((j) => j.priority)).toEqual([0, 0]);
  });
});

describe("retargeting research on a settings change", () => {
  test("clearing or changing the research model re-points or ends queued research", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);

    await offer(at(MINUTE_MS), ["llm:deepseek:deepseek-pro:search"]);
    await putLlmSettings(
      db,
      { research: { provider: "deepseek", model: "deepseek-pro" } },
      at(MINUTE_MS),
    );
    const [moved] = await jobsOf("research");
    expect(moved?.requires).toContain("llm:deepseek:deepseek-pro:search");
    expect(moved?.requires).not.toContain(SEARCH);
    expect(JOBS.research.payload.parse(moved?.payload).model.model).toBe("deepseek-pro");

    await putLlmSettings(db, { research: null }, at(2 * MINUTE_MS));
    expect(await jobsOf("research")).toMatchObject([{ status: "done", result: null }]);
    expect(await rowsOf(loman.id)).toHaveLength(0);
  });

  test("clearing or changing the research model re-points or ends queued traits", async () => {
    await service();
    await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    await landResearch(at(MINUTE_MS));

    await sessionFor(
      db,
      workerId,
      ["llm:deepseek:deepseek-pro:search", "llm:deepseek:deepseek-pro"],
      { now: at(2 * MINUTE_MS) },
    );
    await putLlmSettings(
      db,
      { research: { provider: "deepseek", model: "deepseek-pro" } },
      at(2 * MINUTE_MS),
    );
    const [moved] = await jobsOf("traits");
    expect(moved?.requires).toContain("llm:deepseek:deepseek-pro");
    expect(moved?.requires).not.toContain("llm:deepseek:deepseek-flash");

    await putLlmSettings(db, { research: null }, at(3 * MINUTE_MS));
    expect(await jobsOf("traits")).toMatchObject([{ status: "done", result: null }]);
  });

  test("changing the traits model points queued traits at it when offered, ends them when not", async () => {
    await service();
    await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    await landResearch(at(MINUTE_MS));

    await offer(at(2 * MINUTE_MS), ["llm:anthropic:claude-haiku-5-5"]);
    await putLlmSettings(
      db,
      { traits: { provider: "anthropic", model: "claude-haiku-5-5" } },
      at(2 * MINUTE_MS),
    );
    const [moved] = await jobsOf("traits");
    expect(moved?.status).toBe("queued");
    expect(moved?.requires).toContain("llm:anthropic:claude-haiku-5-5");
    expect(moved?.requires).not.toContain("llm:deepseek:deepseek-flash");
    expect(JOBS.traits.payload.parse(moved?.payload).model.provider).toBe("anthropic");

    await putLlmSettings(
      db,
      { traits: { provider: "anthropic", model: "claude-sonnet-5-5" } },
      at(3 * MINUTE_MS),
    );
    expect(await jobsOf("traits")).toMatchObject([{ status: "done", result: null }]);
  });

  test("clearing research ends queued traits even with a traits model set", async () => {
    await service();
    await prospect();
    await researchOn();
    await offer(t, [SEARCH, "llm:anthropic:claude-haiku-5-5"]);
    await sweep(t);
    await putLlmSettings(
      db,
      { traits: { provider: "anthropic", model: "claude-haiku-5-5" } },
      at(10_000),
    );
    await landResearch(at(MINUTE_MS));
    expect(await jobsOf("traits")).toMatchObject([{ status: "queued" }]);

    await putLlmSettings(db, { research: null }, at(2 * MINUTE_MS));
    expect(await jobsOf("traits")).toMatchObject([{ status: "done", result: null }]);
  });

  test("a research model no worker offers ends queued research as a no_worker skip", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);

    await putLlmSettings(
      db,
      { research: { provider: "deepseek", model: "deepseek-pro" } },
      at(MINUTE_MS),
    );

    expect(await jobsOf("research")).toMatchObject([{ status: "done", result: null }]);
    expect(await rowsOf(loman.id)).toMatchObject([
      { status: "skipped", reason: "no_worker", jobId: null },
    ]);
  });
});

describe("the research decision keeps to prospects", () => {
  test("a company that is not a prospect is not researched", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await db
      .update(leads)
      .set({ status: "disqualified" })
      .where(and(eq(leads.companyId, loman.id)));

    expect((await researchPass(db, t)).queued).toBe(0);
    expect(await jobsOf("research")).toHaveLength(0);
  });
});

describe("research waits for settled facts and evaluated rules", () => {
  test("a fresh company with facts pending is not researched", async () => {
    await service();
    const loman = await prospect("loman.example", { facts: false, evaluated: false });
    await researchOn();
    await offer(t);

    expect((await researchPass(db, t)).queued).toBe(0);
    const out = await refreshProspects(db, t, { flows: ["research"], limit: 200, dryRun: false });
    expect(out.research?.queued).toBe(0);
    expect(await jobsOf("research")).toHaveLength(0);
    expect(await rowsOf(loman.id)).toHaveLength(0);
  });

  test("a company whose facts step is still queued is not researched", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await enqueueStep(
      db as never,
      loman,
      "wikidata",
      "wikidata_lookup",
      { domain: loman.domain },
      at(-3 * HOUR_MS),
    );

    expect((await researchPass(db, t)).queued).toBe(0);
    expect(await jobsOf("research")).toHaveLength(0);
  });

  test("a company with facts settled and rules evaluated is researched", async () => {
    await service();
    await prospect();
    await researchOn();
    await offer(t);

    expect((await researchPass(db, t)).queued).toBe(1);
  });

  test("the disqualified skip waits for the rules evaluated on the facts", async () => {
    await service([MX_GOOGLE, NO_GOOGLE]);
    const loman = await prospect("loman.example", { facts: true, evaluated: false });
    await researchOn();
    await offer(t);

    expect((await researchPass(db, t)).queued).toBe(0);
    expect(await rowsOf(loman.id)).toHaveLength(0);

    await db.transaction((tx) => evaluateCompany(tx, loman.id, at(MINUTE_MS)));
    await drainReevaluations(db, at(MINUTE_MS));
    expect((await researchPass(db, at(2 * MINUTE_MS))).queued).toBe(0);
    expect(await rowsOf(loman.id)).toMatchObject([{ status: "skipped", reason: "disqualified" }]);
  });

  test("a manual add's research runs at the manual add's priority", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await db.transaction((tx) => startFirstPass(tx, loman.id, at(-2 * HOUR_MS)));

    expect((await researchPass(db, t)).queued).toBe(1);
    expect((await jobsOf("research")).map((j) => j.priority)).toEqual([HIGH_PRIORITY]);
  });
});

describe("failed research and skips", () => {
  test("a research job that failed waits a day instead of being queued again at once", async () => {
    await service();
    const loman = await prospect();
    await researchOn();
    await offer(t);
    await sweep(t);
    await db
      .update(jobs)
      .set({ status: "failed", lastError: "timed out", updatedAt: at(MINUTE_MS) });

    await runSweeps(db, at(2 * MINUTE_MS));

    expect(await jobsOf("research")).toHaveLength(1);
    expect(await rowsOf(loman.id)).toMatchObject([{ status: "failed" }]);
  });

  test("a company gets at most one skip row a day", async () => {
    const cloud = await service();
    const loman = await prospect();
    await researchOn();
    await sweep(t);
    expect(await rowsOf(loman.id)).toMatchObject([{ status: "skipped", reason: "no_worker" }]);

    await db
      .update(services)
      .set({ rules: [MX_GOOGLE, NO_GOOGLE], updatedAt: at(MINUTE_MS) })
      .where(eq(services.id, cloud.id));
    await db.transaction((tx) => evaluateCompany(tx, loman.id, at(MINUTE_MS)));
    await db.transaction((tx) => markFitsDue(tx, loman.id));
    await offer(at(HOUR_MS));
    await sweep(at(HOUR_MS));
    expect(await rowsOf(loman.id)).toHaveLength(1);

    await offer(at(DAY_MS + HOUR_MS));
    await db.transaction((tx) => markFitsDue(tx, loman.id));
    await sweep(at(DAY_MS + HOUR_MS));
    expect(await rowsOf(loman.id)).toMatchObject([
      { status: "skipped", reason: "no_worker" },
      { status: "skipped", reason: "disqualified" },
    ]);
  });
});
