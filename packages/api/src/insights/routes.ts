import { createRoute, z } from "@hono/zod-openapi";
import {
  DEFAULT_INSIGHTS_PERIOD,
  InsightsPeriodSchema,
  InsightsSchema,
  ServiceSlugSchema,
  SignalsSectionSchema,
} from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { services } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { readServices } from "./services";
import { readSignals } from "./signals";
import { readSources } from "./sources";

const insightsRoute = createRoute({
  method: "get",
  path: "/insights",
  request: {
    query: z.object({ period: InsightsPeriodSchema.default(DEFAULT_INSIGHTS_PERIOD) }),
  },
  responses: {
    200: {
      description: "Cohort funnels of the period, per source and per service",
      content: { "application/json": { schema: InsightsSchema } },
    },
    400: invalidRequestResponse,
  },
});

const signalsRoute = createRoute({
  method: "get",
  path: "/insights/signals",
  request: {
    query: z.object({
      period: InsightsPeriodSchema.default(DEFAULT_INSIGHTS_PERIOD),
      service: ServiceSlugSchema.optional(),
    }),
  },
  responses: {
    200: {
      description: "Signal features of the period's contacted leads, for all services or one",
      content: { "application/json": { schema: SignalsSectionSchema } },
    },
    400: invalidRequestResponse,
    404: {
      description: "Service not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

/** Dashboard routes reading the Insights sections. */
export function insightRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter()
    .openapi(insightsRoute, async (c) => {
      const { period } = c.req.valid("query");
      const at = now();
      const insights = await db.transaction(
        async (tx) => ({
          sources: await readSources(tx, period, at),
          services: await readServices(tx, period, at),
        }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      return c.json(insights, 200);
    })
    .openapi(signalsRoute, async (c) => {
      const { period, service } = c.req.valid("query");
      let serviceId: string | null = null;
      if (service) {
        const [found] = await db
          .select({ id: services.id })
          .from(services)
          .where(eq(services.slug, service));
        if (!found) return c.json({ error: "not_found" }, 404);
        serviceId = found.id;
      }
      return c.json(await readSignals(db, period, serviceId, now()), 200);
    });
}
