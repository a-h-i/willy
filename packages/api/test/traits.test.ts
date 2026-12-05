import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type Rule } from "@willy/shared";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companyResearch,
  fits,
  jobs,
  ruleResults,
  services,
  signals,
} from "../src/db/schema";
import { claimLeases } from "../src/jobs/queue";
import { ensureLead } from "../src/leads/lifecycle";
import { queueResearch } from "../src/research/queue";
import { putLlmSettings } from "../src/settings/repo";
import { createWorkerToken } from "../src/workers/tokens";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  insertFit,
  resetDb,
  sessionFor,
  testDb,
} from "./helpers";

let db: Db;
let workerId: string;
const t = new Date("2026-12-04T10:00:00Z");
const HOUR_MS = 3_600_000;
const at = (offsetMs: number) => new Date(t.getTime() + offsetMs);

const MODEL = { provider: "deepseek", model: "deepseek-flash" } as const;
const RESEARCH = ["llm:deepseek:deepseek-flash:search", "job:research"];
const TRAITS = ["llm:deepseek:deepseek-flash", "job:traits"];

const BRIEF = {
  text: "## Company\nLoman calls GPT [w1]. It holds SOC 2 [w2].",
  sources: [
    { n: 1, url: "https://loman.example/ai", title: "AI", citedText: "Loman calls GPT [w1]." },
    { n: 2, url: "https://trust.example/loman", title: "Trust", citedText: "SOC 2 [w2]." },
  ],
  usage: { promptTokens: 1200, completionTokens: 300, serverToolUse: { web_search: 2 } },
  seconds: 40,
};

const USES_LLM: Rule = {
  id: "uses-llm",
  label: "Uses LLM APIs",
  kind: "fact",
  expr: 'company.usesLlmApis == "yes"',
  effect: { points: 10 },
};

const answers = (usesLlmApis: "yes" | "no", reason = "The AI page says it calls GPT.") => ({
  usesLlmApis: { value: usesLlmApis, sources: [1], reason },
  compliance: { value: ["soc2"], sources: [2], reason: "The trust page lists SOC 2." },
  stage: { value: "unknown", sources: [], reason: "Nothing found." },
});

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
  const traitsWorker = (await createWorkerToken(db, "w2")).id;
  await sessionFor(db, traitsWorker, [TRAITS[0], "llm:anthropic:claude-haiku-5-5"] as never, {
    now: t,
  });
  await putLlmSettings(db, { research: MODEL }, t);
});

/** Loman, a prospect, with an active service that scores LLM API use. */
async function world() {
  const [company] = await db
    .insert(companies)
    .values({ domain: "loman.example", name: "Loman Brothers" })
    .returning();
  if (!company) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, company.id, t));
  const [service] = await db
    .insert(services)
    .values({
      slug: "llm-ops",
      name: "LLM ops",
      pitch: "We cut your model bill.",
      rules: [USES_LLM],
      llmThreshold: 10,
      active: true,
      activatedAt: ACTIVATED_AT,
    })
    .returning();
  if (!service) throw new Error("service not created");
  return { company, service };
}

async function claim(capabilities: string[], now: Date) {
  const [job] = await claimFor(db, workerId, capabilities, 1, 60, { now });
  if (!job) throw new Error(`no job claimed for ${capabilities.join(",")}`);
  return job;
}

async function landResearch(company: { id: string; domain: string; name: string }, now: Date) {
  await db.transaction((tx) => queueResearch(tx, company, MODEL, now, 10));
  const job = await claim(RESEARCH, now);
  expect(await completeJob(db, job, BRIEF, { now })).toBe("ok");
}

async function landTraits(output: unknown, now: Date) {
  const job = await claim(TRAITS, now);
  expect(await completeJob(db, job, { output }, { now })).toBe("ok");
  return job;
}

const traitRows = (companyId: string) =>
  db
    .select()
    .from(signals)
    .where(and(eq(signals.companyId, companyId), eq(signals.step, "research")))
    .orderBy(asc(signals.key));

const mergeSeq = async (companyId: string) =>
  (await db.select().from(companies).where(eq(companies.id, companyId)))[0]?.mergeSeq ?? 0;

describe("traits", () => {
  test("a research landing queues traits on the traits model, not the research model", async () => {
    await putLlmSettings(db, { traits: { provider: "anthropic", model: "claude-haiku-5-5" } }, t);
    const { company } = await world();

    await landResearch(company, t);

    const [job] = await db.select().from(jobs).where(eq(jobs.type, "traits"));
    expect(job?.requires).toContain("llm:anthropic:claude-haiku-5-5");
    expect(job?.requires).not.toContain("llm:deepseek:deepseek-flash");
    const payload = JOBS.traits.payload.parse(job?.payload);
    expect(payload.model.provider).toBe("anthropic");
    expect(payload.model.model).toBe("claude-haiku-5-5");
  });

  test("a research landing queues traits on the research setting's model with thinking off", async () => {
    const { company } = await world();

    await landResearch(company, t);

    const queued = await db.select().from(jobs).where(eq(jobs.type, "traits"));
    expect(queued).toHaveLength(1);
    const [job] = queued;
    expect(job?.flowNode).toBe("traits");
    expect(job?.requires).toContain("llm:deepseek:deepseek-flash");
    expect(job?.requires).not.toContain("llm:deepseek:deepseek-flash:search");
    const [row] = await db.select().from(companyResearch);
    const payload = JOBS.traits.payload.parse(job?.payload);
    expect(payload.researchId).toBe(row?.id ?? "");
    expect(payload.model.model).toBe("deepseek-flash");
    expect(payload.prompt.version).toBe("traits-v1");
  });

  test("a brief stored on openai/deepseek-flash queues traits on llm:deepseek:deepseek-flash", async () => {
    const { company } = await world();
    const legacy = { provider: "openai", model: "deepseek-flash" } as const;
    const caps = ["llm:openai:deepseek-flash:search", "job:research"];
    const session = await sessionFor(db, workerId, caps, { now: t });
    await db.transaction((tx) => queueResearch(tx, company, legacy, t, 10));
    const [research] = (await claimLeases(db, session, caps, [], 1, 60, { now: t })).jobs;
    if (!research) throw new Error("research not claimed");
    expect(await completeJob(db, research, BRIEF, { now: t })).toBe("ok");

    const [row] = await db.select().from(companyResearch);
    expect(row?.provider).toBe("openai");
    const [job] = await db.select().from(jobs).where(eq(jobs.type, "traits"));
    expect(JOBS.traits.payload.parse(job?.payload).model.provider).toBe("deepseek");
    expect(job?.requires).toContain("llm:deepseek:deepseek-flash");
    expect(job?.requires).not.toContain("llm:openai:deepseek-flash");
  });

  test("landed traits become research signals that rules read", async () => {
    const { company, service } = await world();
    await landResearch(company, t);

    await landTraits(answers("yes"), at(HOUR_MS));
    await drainReevaluations(db, at(HOUR_MS));

    const rows = await traitRows(company.id);
    expect(rows.map((r) => r.key)).toEqual(["trait:compliance:soc2", "trait:usesLlmApis:yes"]);
    expect(rows[1]?.url).toBe("https://loman.example/ai");
    expect(rows[1]?.value).toEqual({
      trait: "usesLlmApis",
      answer: "yes",
      sources: ["https://loman.example/ai"],
    });
    const [result] = await db
      .select()
      .from(ruleResults)
      .where(eq(ruleResults.serviceId, service.id));
    expect(result?.score).toBe(10);
    expect(result?.matches.map((m) => m.ruleId)).toEqual(["uses-llm"]);
  });

  test("an unchanged refresh keeps trait rows and does not move mergeSeq", async () => {
    const { company } = await world();
    await landResearch(company, t);
    await landTraits(answers("yes"), at(HOUR_MS));
    await drainReevaluations(db, at(HOUR_MS));
    const before = await traitRows(company.id);
    const seq = await mergeSeq(company.id);

    await landResearch(company, at(2 * HOUR_MS));
    await landTraits(answers("yes", "Reworded: the AI page names GPT."), at(3 * HOUR_MS));
    await drainReevaluations(db, at(3 * HOUR_MS));

    const after = await traitRows(company.id);
    expect(after.map((r) => [r.key, r.observedAt, r.jobId, r.evidence])).toEqual(
      before.map((r) => [r.key, r.observedAt, r.jobId, r.evidence]),
    );
    expect(await mergeSeq(company.id)).toBe(seq);
  });

  test("a changed trait rewrites the signals and stales fits", async () => {
    const { company, service } = await world();
    await landResearch(company, t);
    await landTraits(answers("yes"), at(HOUR_MS));
    await drainReevaluations(db, at(HOUR_MS));
    const fit = await insertFit(db, {
      companyId: company.id,
      serviceId: service.id,
      createdAt: at(HOUR_MS),
      mergeSeq: await mergeSeq(company.id),
    });

    await landResearch(company, at(2 * HOUR_MS));
    await landTraits(answers("no"), at(3 * HOUR_MS));
    await drainReevaluations(db, at(3 * HOUR_MS));

    expect((await traitRows(company.id)).map((r) => r.key)).toEqual([
      "trait:compliance:soc2",
      "trait:usesLlmApis:no",
    ]);
    const [row] = await db.select().from(fits).where(eq(fits.id, fit.id));
    expect(row?.staleAt).toEqual(at(3 * HOUR_MS));
  });

  test("traits for an older brief are ignored and queued again for the current brief", async () => {
    const { company } = await world();
    await landResearch(company, t);
    const old = await claim(TRAITS, at(HOUR_MS));
    await landResearch(company, at(HOUR_MS + 10_000));

    expect(
      await completeJob(db, old, { output: answers("yes") }, { now: at(HOUR_MS + 20_000) }),
    ).toBe("ok");
    await drainReevaluations(db, at(HOUR_MS + 20_000));

    expect(await traitRows(company.id)).toEqual([]);
    const current = await latestBriefId(company.id);
    expect(await queuedTraits()).toEqual([current]);
  });

  test("a stale traits result keeps the old traits until the current brief's land", async () => {
    const { company } = await world();
    await landResearch(company, t);
    await landTraits(answers("yes"), at(HOUR_MS));
    await drainReevaluations(db, at(HOUR_MS));
    const before = await traitRows(company.id);
    await landResearch(company, at(2 * HOUR_MS));
    const stale = await claim(TRAITS, at(2 * HOUR_MS));
    await landResearch(company, at(2 * HOUR_MS + 10_000));

    expect(
      await completeJob(db, stale, { output: answers("no") }, { now: at(2 * HOUR_MS + 20_000) }),
    ).toBe("ok");
    await drainReevaluations(db, at(2 * HOUR_MS + 20_000));

    expect(await traitRows(company.id)).toEqual(before);
    expect(await queuedTraits()).toEqual([await latestBriefId(company.id)]);

    await landTraits(answers("no"), at(3 * HOUR_MS));
    await drainReevaluations(db, at(3 * HOUR_MS));

    expect((await traitRows(company.id)).map((r) => r.key)).toEqual([
      "trait:compliance:soc2",
      "trait:usesLlmApis:no",
    ]);
  });

  test("a current traits result queues no more traits", async () => {
    const { company } = await world();
    await landResearch(company, t);

    await landTraits(answers("yes"), at(HOUR_MS));

    expect(await queuedTraits()).toEqual([]);
  });

  test("a brief too long for the traits prompt still lands and queues traits", async () => {
    const { company } = await world();
    const long = (n: number) => `https://loman.example/${"a".repeat(3000)}/${n}`;
    const sources = Array.from({ length: 20 }, (_, i) => ({
      n: i + 1,
      url: long(i + 1),
      title: "<".repeat(300),
      citedText: "<".repeat(500),
    }));
    const text = `${sources.map((s) => `[w${s.n}]`).join(" ")} ${"<".repeat(19_000)}`;
    await db.transaction((tx) => queueResearch(tx, company, MODEL, t, 10));
    const job = await claim(RESEARCH, t);

    expect(await completeJob(db, job, { ...BRIEF, text, sources }, { now: t })).toBe("ok");

    expect(await queuedTraits()).toEqual([await latestBriefId(company.id)]);
  });
});

const queuedTraits = async () =>
  (
    await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "traits"), eq(jobs.status, "queued")))
  ).map((j) => JOBS.traits.payload.parse(j.payload).researchId);

async function latestBriefId(companyId: string) {
  const [row] = await db
    .select({ id: companyResearch.id })
    .from(companyResearch)
    .where(eq(companyResearch.companyId, companyId))
    .orderBy(desc(companyResearch.finishedAt))
    .limit(1);
  if (!row) throw new Error("no research row");
  return row.id;
}
