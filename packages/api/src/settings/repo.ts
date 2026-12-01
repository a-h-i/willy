import {
  DEFAULT_LLM_SETTINGS,
  type LeadSettings,
  LeadSettingsSchema,
  type LlmSettings,
  LlmSettingsSchema,
  type RankingWeights,
  RankingWeightsSchema,
} from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { settings } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";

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

/** The LLM task settings, or the defaults when none are stored or the stored value is invalid. */
export async function getLlmSettings(db: DbOrTx): Promise<LlmSettings> {
  const parsed = LlmSettingsSchema.safeParse(await read(db, LLM_TASKS));
  return parsed.success ? parsed.data : DEFAULT_LLM_SETTINGS;
}

export async function putLlmSettings(db: DbOrTx, value: LlmSettings): Promise<void> {
  await write(db, LLM_TASKS, LlmSettingsSchema.parse(value));
}

/** The ranking weights, with defaults for anything not stored or invalid. */
export async function getRankingWeights(db: DbOrTx): Promise<RankingWeights> {
  const parsed = RankingWeightsSchema.safeParse((await read(db, RANKING_WEIGHTS)) ?? {});
  return parsed.success ? parsed.data : RankingWeightsSchema.parse({});
}

export async function putRankingWeights(db: DbOrTx, value: RankingWeights): Promise<void> {
  await write(db, RANKING_WEIGHTS, RankingWeightsSchema.parse(value));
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
}

/** The lead settings, with defaults for anything not stored or invalid. */
export async function getLeadSettings(db: DbOrTx): Promise<LeadSettings> {
  const parsed = LeadSettingsSchema.safeParse((await read(db, LEAD_SETTINGS)) ?? {});
  return parsed.success ? parsed.data : LeadSettingsSchema.parse({});
}

export async function putLeadSettings(db: DbOrTx, value: LeadSettings): Promise<void> {
  await write(db, LEAD_SETTINGS, LeadSettingsSchema.parse(value));
}
