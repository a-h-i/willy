import {
  DEFAULT_LLM_SETTINGS,
  type LeadSettings,
  type LeadSettingsPatch,
  LeadSettingsSchema,
  type LlmSettings,
  type LlmSettingsPatch,
  LlmSettingsSchema,
  modelRequirement,
  type RankingWeights,
  RankingWeightsSchema,
  type ResolvedLlmSettings,
  researchRequirement,
  traitsModel,
} from "@willy/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { jobs, settings } from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import { recordSkip } from "../research/store";
import { offeredWithinDay } from "../workers/offered";

const LLM_TASKS = "llmTasks";
const RANKING_WEIGHTS = "rankingWeights";
const STARTER_RULES_SEEDED = "starterRulesSeeded";
const RANK_EPOCH = "rankEpoch";
const LEAD_SETTINGS = "leadSettings";

async function read(db: DbOrTx, key: string): Promise<unknown> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key));
  return row?.value;
}

async function write(db: DbOrTx, key: string, value: unknown): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
}

function storedLlmSettings(value: unknown): LlmSettings {
  const parsed = LlmSettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_LLM_SETTINGS;
}

function resolveLlm(value: LlmSettings): ResolvedLlmSettings {
  const model =
    value.qualify.provider === "ollama" ? value.qualify.model : DEFAULT_LLM_SETTINGS.qualify.model;
  return { ...value, facts: value.facts ?? { provider: "ollama", model } };
}

/** The LLM settings, or the defaults when none are stored or the stored value is invalid; an unset facts model is an Ollama qualify model, else the default one. */
export async function getLlmSettings(db: DbOrTx): Promise<ResolvedLlmSettings> {
  return resolveLlm(storedLlmSettings(await read(db, LLM_TASKS)));
}

/** The `llm:` requirement swapped for `capability` and the payload model pointed at `model`. */
function retarget(capability: string, model: { provider: string; model: string }) {
  const json = JSON.stringify({ provider: model.provider, model: model.model });
  return {
    requires: sql`ARRAY(SELECT r FROM unnest(${jobs.requires}) AS r WHERE r NOT LIKE 'llm:%') || ${capability}::text`,
    payload: sql`jsonb_set(${jobs.payload}, '{model}', (${jobs.payload}->'model') || ${json}::jsonb)`,
  };
}

/** Queued `llm_extract` steps of these nodes whose requirements lack `capability`, or all of them when it is null. */
const queuedSteps = (nodes: string[], capability: string | null) =>
  and(
    eq(jobs.type, "llm_extract"),
    eq(jobs.status, "queued"),
    inArray(jobs.flowNode, nodes),
    capability === null ? undefined : sql`NOT (${capability} = ANY(${jobs.requires}))`,
  );

/** Points the queued facts model steps at the current facts models: the local steps at the facts model, the remote ones at the remote model, and ends the remote ones as skipped when it is unset or no worker offered it within the last day; steps already on their model are left alone. */
export async function retargetFactsSteps(tx: DbOrTx, now: Date): Promise<void> {
  const { facts, factsRemote } = await getLlmSettings(tx);
  let retargeted = 0;
  let ended = 0;
  const local = modelRequirement(facts.provider, facts.model);
  if (local !== null) {
    const rows = await tx
      .update(jobs)
      .set(retarget(local, facts))
      .where(queuedSteps(["pages", "search-local"], local))
      .returning({ id: jobs.id });
    retargeted += rows.length;
  }
  const remote = factsRemote && modelRequirement(factsRemote.provider, factsRemote.model);
  const offered = remote ? await offeredWithinDay(tx, remote, now) : false;
  if (factsRemote && remote && offered) {
    const rows = await tx
      .update(jobs)
      .set(retarget(remote, factsRemote))
      .where(queuedSteps(["search-remote"], remote))
      .returning({ id: jobs.id });
    retargeted += rows.length;
  } else if (factsRemote === null || remote) {
    const skipped = await tx
      .update(jobs)
      .set({ status: "done", result: null, updatedAt: now })
      .where(queuedSteps(["search-remote"], null))
      .returning({ id: jobs.id });
    ended = skipped.length;
  }
  if (retargeted + ended > 0) touch(tx, { kind: "queue" });
  if (ended > 0) touch(tx, { kind: "pipelines" });
}

/** Queued jobs of the type whose requirements lack `capability`, or all of them when it is null. */
const queuedOfType = (type: "research" | "traits", capability: string | null) =>
  and(
    eq(jobs.type, type),
    eq(jobs.status, "queued"),
    capability === null ? undefined : sql`NOT (${capability} = ANY(${jobs.requires}))`,
  );

/** Retargets queued research and traits to their models when a worker offered them within the day, else ends them. */
export async function retargetResearch(tx: Tx, now: Date): Promise<void> {
  const settings = await getLlmSettings(tx);
  const { research } = settings;
  const end = { status: "done" as const, result: null, updatedAt: now };
  let changed = 0;
  const search = research && researchRequirement(research);
  if (research && search && (await offeredWithinDay(tx, search, now))) {
    const rows = await tx
      .update(jobs)
      .set(retarget(search, research))
      .where(queuedOfType("research", search))
      .returning({ id: jobs.id });
    changed += rows.length;
  } else {
    const ended = await tx
      .update(jobs)
      .set(end)
      .where(queuedOfType("research", null))
      .returning({ companyId: jobs.companyId });
    if (research) {
      for (const { companyId } of ended) {
        if (companyId !== null) await recordSkip(tx, companyId, "no_worker", research, now);
      }
    }
    changed += ended.length;
  }
  const traits = traitsModel(settings);
  const plain = traits && modelRequirement(traits.provider, traits.model);
  if (traits && plain && (await offeredWithinDay(tx, plain, now))) {
    const rows = await tx
      .update(jobs)
      .set(retarget(plain, traits))
      .where(queuedOfType("traits", plain))
      .returning({ id: jobs.id });
    changed += rows.length;
  } else {
    const rows = await tx
      .update(jobs)
      .set(end)
      .where(queuedOfType("traits", null))
      .returning({ id: jobs.id });
    changed += rows.length;
  }
  if (changed > 0) {
    touch(tx, { kind: "pipelines" });
    touch(tx, { kind: "queue" });
  }
}

/** Merges the patch into the stored LLM settings under the row lock; research null drops traits, and traits without research is refused. */
export async function putLlmSettings(
  db: DbOrTx,
  patch: LlmSettingsPatch,
  now = new Date(),
): Promise<ResolvedLlmSettings | { refused: "traits_need_research" }> {
  return db.transaction(async (tx) => {
    await tx
      .insert(settings)
      .values({ key: LLM_TASKS, value: DEFAULT_LLM_SETTINGS })
      .onConflictDoNothing({ target: settings.key });
    const [row] = await tx
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, LLM_TASKS))
      .for("update");
    const stored = storedLlmSettings(row?.value);
    const keepFacts =
      stored.facts === undefined && patch.qualify && patch.qualify.provider !== "ollama";
    const facts = keepFacts ? { facts: resolveLlm(stored).facts } : {};
    const { traits: _, ...rest } = { ...stored, ...facts, ...patch };
    const research = rest.research ?? null;
    if (patch.traits && research === null) return { refused: "traits_need_research" as const };
    const traits = patch.traits === undefined ? stored.traits : patch.traits;
    const merged = LlmSettingsSchema.parse({
      ...rest,
      ...(research === null || traits == null ? {} : { traits }),
    });
    await write(tx, LLM_TASKS, merged);
    await retargetFactsSteps(tx, now);
    await retargetResearch(tx, now);
    touch(tx, { kind: "settings" });
    return resolveLlm(merged);
  });
}

/** The ranking weights, with defaults for anything not stored or invalid. */
export async function getRankingWeights(db: DbOrTx): Promise<RankingWeights> {
  const parsed = RankingWeightsSchema.safeParse((await read(db, RANKING_WEIGHTS)) ?? {});
  return parsed.success ? parsed.data : RankingWeightsSchema.parse({});
}

export async function putRankingWeights(db: DbOrTx, value: RankingWeights): Promise<void> {
  await write(db, RANKING_WEIGHTS, RankingWeightsSchema.parse(value));
  touch(db, { kind: "settings" });
}

export async function starterRulesSeeded(db: DbOrTx): Promise<boolean> {
  return (await read(db, STARTER_RULES_SEEDED)) === true;
}

export async function markStarterRulesSeeded(db: DbOrTx): Promise<void> {
  await write(db, STARTER_RULES_SEEDED, true);
}

/** When anything every lead's rank depends on last changed, or null when it never has. */
export async function getRankEpoch(db: DbOrTx): Promise<Date | null> {
  const value = await read(db, RANK_EPOCH);
  return typeof value === "string" ? new Date(value) : null;
}

/** Marks every lead's rank stale as of `now`; runs on the pool after the change commits. */
export async function bumpRankEpoch(db: Db, now: Date): Promise<void> {
  await write(db, RANK_EPOCH, now.toISOString());
  touch(db, { kind: "settings" });
}

/** The lead settings, with defaults for anything not stored or invalid. */
export async function getLeadSettings(db: DbOrTx): Promise<LeadSettings> {
  const parsed = LeadSettingsSchema.safeParse((await read(db, LEAD_SETTINGS)) ?? {});
  return parsed.success ? parsed.data : LeadSettingsSchema.parse({});
}

/** Merges the patch's keys into the stored lead settings under the row lock; returns the result. */
export async function putLeadSettings(db: DbOrTx, patch: LeadSettingsPatch): Promise<LeadSettings> {
  return db.transaction(async (tx) => {
    await tx
      .insert(settings)
      .values({ key: LEAD_SETTINGS, value: LeadSettingsSchema.parse({}) })
      .onConflictDoNothing({ target: settings.key });
    const [row] = await tx
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, LEAD_SETTINGS))
      .for("update");
    const stored = LeadSettingsSchema.safeParse(row?.value);
    const merged = LeadSettingsSchema.parse({
      ...(stored.success ? stored.data : {}),
      ...definedOnly(patch),
    });
    await write(tx, LEAD_SETTINGS, merged);
    touch(tx, { kind: "settings" });
    return merged;
  });
}

function definedOnly<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}
