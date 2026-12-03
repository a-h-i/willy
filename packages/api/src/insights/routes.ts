import { createRoute, z } from "@hono/zod-openapi";
import { DEFAULT_INSIGHTS_PERIOD, InsightsPeriodSchema, InsightsSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { invalidRequestResponse, newRouter } from "../http";
import { readSources } from "./sources";

const insightsRoute = createRoute({
  method: "get",
  path: "/insights",
  request: {
    query: z.object({ period: InsightsPeriodSchema.default(DEFAULT_INSIGHTS_PERIOD) }),
  },
  responses: {
    200: {
      description: "Cohort funnels of the period, per source",
      content: { "application/json": { schema: InsightsSchema } },
    },
    400: invalidRequestResponse,
  },
});

/** Dashboard routes reading the Insights sections. */
export function insightRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter().openapi(insightsRoute, async (c) => {
    const { period } = c.req.valid("query");
    return c.json({ sources: await readSources(db, period, now()) }, 200);
  });
}
