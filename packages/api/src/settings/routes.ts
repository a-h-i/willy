import { createRoute, z } from "@hono/zod-openapi";
import {
  JOBS,
  LeadSettingsPatchSchema,
  LeadSettingsSchema,
  LlmProviderNameSchema,
  LlmSettingsPatchSchema,
  type LlmStatus,
  LlmStatusSchema,
  llmTaskRequirement,
  modelRequirement,
  type OfferedModel,
  OfferedModelSchema,
  RankingWeightsSchema,
  ResolvedLlmSettingsSchema,
  researchRequirement,
  SEARCHING_PROVIDERS,
} from "@willy/shared";
import { and, count, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { jobs, workerSessions, workers } from "../db/schema";
import { ErrorSchema, InvalidRequestSchema, invalidRequestResponse, newRouter } from "../http";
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
    400: json(
      "Invalid request, not a valid model name, or a traits model without research",
      z.union([ErrorSchema, InvalidRequestSchema]),
    ),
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
  request: { body: body(LeadSettingsPatchSchema) },
  responses: { 200: json("Saved", LeadSettingsSchema), 400: invalidRequestResponse },
});

const getLlmStatusRoute = createRoute({
  method: "get",
  path: "/settings/llm/status",
  responses: {
    200: json("Queued fits and the live sessions offering the model", LlmStatusSchema),
  },
});

const getLlmModelsRoute = createRoute({
  method: "get",
  path: "/settings/llm/models",
  responses: {
    200: json(
      "The models live worker sessions offer, by provider and name",
      OfferedModelSchema.array(),
    ),
  },
});

/** The `llm:<provider>:<model>` capabilities of live sessions, with `:search` folded into a flag, de-duplicated and sorted by provider then model. */
async function offeredModels(db: Db, now: Date): Promise<OfferedModel[]> {
  const searching = sql.join(
    [...SEARCHING_PROVIDERS].map((p) => sql`${p}`),
    sql`, `,
  );
  const rows = await db.execute<{ provider: string; model: string; search: boolean }>(sql`
    SELECT provider, model, bool_or(is_search) AS search
    FROM (
      SELECT split_part(cap, ':', 2) AS provider,
             CASE WHEN split_part(cap, ':', 2) IN (${searching}) AND cap LIKE '%:search'
                  THEN regexp_replace(substr(cap, length(split_part(cap, ':', 2)) + 6), ':search$', '')
                  ELSE substr(cap, length(split_part(cap, ':', 2)) + 6) END AS model,
             split_part(cap, ':', 2) IN (${searching}) AND cap LIKE '%:search' AS is_search
      FROM ${workerSessions}
      JOIN ${workers} ON ${workers.id} = ${workerSessions.workerId}
      CROSS JOIN LATERAL unnest(${workerSessions.capabilities}) AS cap
      WHERE ${liveSession(now)}
        AND split_part(cap, ':', 2) IN (${sql.join(
          LlmProviderNameSchema.options.map((p) => sql`${p}`),
          sql`, `,
        )})
        AND split_part(cap, ':', 3) <> ''
    ) offered
    GROUP BY provider, model
    ORDER BY provider COLLATE "C", model COLLATE "C"`);
  return OfferedModelSchema.array().parse([...rows]);
}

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
    .select({ capabilities: workerSessions.capabilities })
    .from(workerSessions)
    .innerJoin(workers, eq(workers.id, workerSessions.workerId))
    .where(
      and(liveSession(now), sql`${workerSessions.capabilities} @> ARRAY[${QUALIFY_FIT}]::text[]`),
    );
  const offeredBy = fitSessions.filter((s) =>
    resolver.servableTasks(s.capabilities).includes(requirement),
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
      const models = [patch.qualify, patch.facts, patch.factsRemote, patch.traits].filter(
        (m) => m != null,
      );
      const researchInvalid =
        patch.research != null && researchRequirement(patch.research) === null;
      if (researchInvalid || models.some((m) => modelRequirement(m.provider, m.model) === null)) {
        return c.json({ error: "invalid_model" }, 400);
      }
      const saved = await putLlmSettings(db, patch, now());
      if ("refused" in saved) {
        const message = "A traits model needs a research model";
        return c.json(
          { error: "invalid_request" as const, issues: [{ path: ["traits"], message }] },
          400,
        );
      }
      return c.json(saved, 200);
    })

    .openapi(getLeadsRoute, async (c) => c.json(await getLeadSettings(db), 200))

    .openapi(putLeadsRoute, async (c) => {
      return c.json(await putLeadSettings(db, c.req.valid("json")), 200);
    })

    .openapi(getLlmStatusRoute, async (c) => c.json(await llmStatus(db, now()), 200))

    .openapi(getLlmModelsRoute, async (c) => c.json(await offeredModels(db, now()), 200));
}
