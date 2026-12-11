import { createRoute, z } from "@hono/zod-openapi";
import {
  BlocklistSchema,
  ManualBatchResultSchema,
  ManualPipelineRefusalSchema,
  ManualRefusalSchema,
} from "@willy/shared";
import { AddManualBatchSchema, AddManualCompanySchema } from "@willy/shared/manual";
import type { Db } from "../db/client";
import { settings } from "../db/schema";
import { InvalidRequestSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { touch } from "../live/touch";
import { readBlocklist } from "./blocklist";
import { addManualBatch, addManualCompany } from "./manual";

const BLOCKLIST_KEY = "domainBlocklist";

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});
const manualConflict = json(
  "The Manual pipeline did not finish the add (manual_pipeline)",
  ManualPipelineRefusalSchema,
);

const addCompanyRoute = createRoute({
  method: "post",
  path: "/manual/companies",
  request: { body: body(AddManualCompanySchema) },
  responses: {
    201: json(
      "Company added, with the Manual pipeline's run",
      z.object({ companyId: z.uuid(), runId: z.uuid() }),
    ),
    400: json(
      "Request failed validation, or the domain was refused",
      z.union([InvalidRequestSchema, ManualRefusalSchema]),
    ),
    409: manualConflict,
  },
});

const addBatchRoute = createRoute({
  method: "post",
  path: "/manual/companies/batch",
  request: { body: body(AddManualBatchSchema) },
  responses: {
    200: json("What came of each distinct entry", ManualBatchResultSchema),
    400: invalidRequestResponse,
    409: manualConflict,
  },
});

const getBlocklistRoute = createRoute({
  method: "get",
  path: "/settings/blocklist",
  responses: { 200: json("Blocked domains", BlocklistSchema) },
});

const putBlocklistRoute = createRoute({
  method: "put",
  path: "/settings/blocklist",
  request: { body: body(BlocklistSchema) },
  responses: { 200: json("Replaced", BlocklistSchema), 400: invalidRequestResponse },
});

/** Dashboard routes for adding companies by hand and for the global domain blocklist. */
export function manualRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter<SessionEnv>()
    .openapi(addCompanyRoute, async (c) => {
      const userId = c.var.user.id;
      const outcome = await addManualCompany(
        db,
        c.req.valid("json").domain,
        userId,
        now(),
        c.var.log,
      );
      if ("manualPipeline" in outcome) {
        return c.json({ error: "manual_pipeline" as const, reason: outcome.manualPipeline }, 409);
      }
      if (!outcome.added) {
        return c.json({ error: "refused" as const, issues: [outcome.issue] }, 400);
      }
      const { runId, companyId } = outcome;
      c.var.log.debug({ runId, companyId, userId }, "manual add");
      return c.json({ companyId, runId }, 201);
    })

    .openapi(addBatchRoute, async (c) => {
      const userId = c.var.user.id;
      const { entries, dryRun } = c.req.valid("json");
      const outcome = await addManualBatch(db, entries, userId, now(), c.var.log, dryRun);
      if ("manualPipeline" in outcome) {
        return c.json({ error: "manual_pipeline" as const, reason: outcome.manualPipeline }, 409);
      }
      const added = outcome.results.filter((r) => r.outcome === "added").length;
      c.var.log.debug({ userId, entries: outcome.results.length, added }, "manual batch add");
      return c.json(outcome, 200);
    })

    .openapi(getBlocklistRoute, async (c) => c.json({ domains: await readBlocklist(db) }, 200))

    .openapi(putBlocklistRoute, async (c) => {
      const domains = [...new Set(c.req.valid("json").domains)];
      await db
        .insert(settings)
        .values({ key: BLOCKLIST_KEY, value: domains })
        .onConflictDoUpdate({ target: settings.key, set: { value: domains } });
      touch(db, { kind: "settings" });
      return c.json({ domains }, 200);
    });
}
