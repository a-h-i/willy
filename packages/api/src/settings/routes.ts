import { createRoute, type z } from "@hono/zod-openapi";
import {
  JOBS,
  LeadSettingsSchema,
  LlmSettingsPatchSchema,
  type LlmStatus,
  LlmStatusSchema,
  llmTaskRequirement,
  modelCapability,
  RankingWeightsSchema,
  ResolvedLlmSettingsSchema,
} from "@willy/shared";
import { and, count, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { jobs, workerSessions, workers } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { llmResolver } from "../llm/resolve";
import { liveSession } from "../workers/live";
import {
  bumpRankEpoch,
  getLeadSettings,
  getLlmSettings,
  getRankingWeights,
  putLeadSettings,
  putLlmSettings,
  putRankingWeights,
} from "./repo";

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});

const QUALIFY_FIT = `job:${JOBS.qualify_fit.type}`;

const getRankingRoute = createRoute({
  method: "get",
  path: "/settings/ranking",
  responses: { 200: json("Ranking weights", RankingWeightsSchema) },
});

const putRankingRoute = createRoute({
  method: "put",
  path: "/settings/ranking",
  request: { body: body(RankingWeightsSchema) },
  responses: { 200: json("Saved", RankingWeightsSchema), 400: invalidRequestResponse },
});

const getLlmRoute = createRoute({
  method: "get",
  path: "/settings/llm",
  responses: { 200: json("LLM settings", ResolvedLlmSettingsSchema) },
});

const putLlmRoute = createRoute({
  method: "put",
  path: "/settings/llm",
  request: { body: body(LlmSettingsPatchSchema) },
  responses: {
    200: json(
      "Saved, merged into the stored settings; applies from the next lease",
      ResolvedLlmSettingsSchema,
    ),
    400: json("Invalid request or not a valid model name", ErrorSchema),
  },
});

const getLeadsRoute = createRoute({
  method: "get",
  path: "/settings/leads",
  responses: { 200: json("Lead settings", LeadSettingsSchema) },
});

const putLeadsRoute = createRoute({
  method: "put",
  path: "/settings/leads",
  request: { body: body(LeadSettingsSchema) },
  responses: { 200: json("Saved", LeadSettingsSchema), 400: invalidRequestResponse },
});

const getLlmStatusRoute = createRoute({
  method: "get",
  path: "/settings/llm/status",
  responses: {
    200: json("Queued fits and the live sessions offering the model", LlmStatusSchema),
  },
});

/** Queued fits and how many live sessions can serve the qualify task. */
async function llmStatus(db: Db, now: Date): Promise<LlmStatus> {
  const settings = await getLlmSettings(db);
  const { qualify } = settings;
  const [queued] = await db
    .select({ n: count() })
    .from(jobs)
    .where(and(eq(jobs.type, "qualify_fit"), eq(jobs.status, "queued")));
  const resolver = llmResolver(settings);
  const requirement = llmTaskRequirement("qualify");
  const fitSessions = await db
    .select({ capabilities: workerSessions.capabilities, prompts: workerSessions.prompts })
    .from(workerSessions)
    .innerJoin(workers, eq(workers.id, workerSessions.workerId))
    .where(
      and(liveSession(now), sql`${workerSessions.capabilities} @> ARRAY[${QUALIFY_FIT}]::text[]`),
    );
  const offeredBy = fitSessions.filter((s) =>
    resolver.servableTasks(s.capabilities, s.prompts).includes(requirement),
  ).length;
  return { qualify: { model: qualify.model, queuedFits: queued?.n ?? 0, offeredBy } };
}

/** Dashboard routes for ranking weights, lead settings and the LLM task settings. */
export function settingsRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter()

    .openapi(getRankingRoute, async (c) => c.json(await getRankingWeights(db), 200))

    .openapi(putRankingRoute, async (c) => {
      const weights = c.req.valid("json");
      await putRankingWeights(db, weights);
      await bumpRankEpoch(db, now());
      return c.json(weights, 200);
    })

    .openapi(getLlmRoute, async (c) => c.json(await getLlmSettings(db), 200))

    .openapi(putLlmRoute, async (c) => {
      const patch = c.req.valid("json");
      const models = [patch.qualify, patch.facts].filter((m) => m !== undefined);
      if (models.some((m) => modelCapability(m.provider, m.model) === null)) {
        return c.json({ error: "invalid_model" }, 400);
      }
      return c.json(await putLlmSettings(db, patch), 200);
    })

    .openapi(getLeadsRoute, async (c) => c.json(await getLeadSettings(db), 200))

    .openapi(putLeadsRoute, async (c) => {
      const value = c.req.valid("json");
      await putLeadSettings(db, value);
      return c.json(value, 200);
    })

    .openapi(getLlmStatusRoute, async (c) => c.json(await llmStatus(db, now()), 200));
}
