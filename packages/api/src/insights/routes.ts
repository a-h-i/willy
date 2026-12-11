import { createRoute, z } from "@hono/zod-openapi";
import { DEFAULT_INSIGHTS_PERIOD, InsightsPeriodSchema, InsightsSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { invalidRequestResponse, newRouter } from "../http";
import { readFoundBy } from "./found-by";
import { readServices } from "./services";

const insightsRoute = createRoute({
  method: "get",
  path: "/insights",
  request: {
    query: z.object({ period: InsightsPeriodSchema.default(DEFAULT_INSIGHTS_PERIOD) }),
  },
  responses: {
    200: {
      description: "Cohort funnels of the period, per finding pipeline and per service",
      content: { "application/json": { schema: InsightsSchema } },
    },
    400: invalidRequestResponse,
  },
});

/** Dashboard routes reading the Insights sections. */
export function insightRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter().openapi(insightsRoute, async (c) => {
    const { period } = c.req.valid("query");
    const at = now();
    const insights = await db.transaction(
      async (tx) => ({
        foundBy: await readFoundBy(tx, period, at),
        services: await readServices(tx, period, at),
      }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    return c.json(insights, 200);
  });
}
