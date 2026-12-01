import { createRoute, type z } from "@hono/zod-openapi";
import { LlmSettingsSchema, modelCapability, RankingWeightsSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { retargetQueuedFits } from "../qualify/enqueue";
import { getLlmSettings, getRankingWeights, putLlmSettings, putRankingWeights } from "./repo";

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});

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
  responses: { 200: json("LLM task settings", LlmSettingsSchema) },
});

const putLlmRoute = createRoute({
  method: "put",
  path: "/settings/llm",
  request: { body: body(LlmSettingsSchema) },
  responses: {
    200: json("Saved; queued fit jobs now use the new model", LlmSettingsSchema),
    400: json("Invalid request or a model name no worker can offer", ErrorSchema),
  },
});

/** Dashboard routes for ranking weights and the LLM task settings. */
export function settingsRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter()

    .openapi(getRankingRoute, async (c) => c.json(await getRankingWeights(db), 200))

    .openapi(putRankingRoute, async (c) => {
      const weights = c.req.valid("json");
      await putRankingWeights(db, weights);
      return c.json(weights, 200);
    })

    .openapi(getLlmRoute, async (c) => c.json(await getLlmSettings(db), 200))

    .openapi(putLlmRoute, async (c) => {
      const value = c.req.valid("json");
      if (modelCapability(value.qualify.provider, value.qualify.model) === null) {
        return c.json({ error: "invalid_model" }, 400);
      }
      await db.transaction(async (tx) => {
        await putLlmSettings(tx, value);
        await retargetQueuedFits(tx, now());
      });
      return c.json(value, 200);
    });
}
