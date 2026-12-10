import { createRoute, z } from "@hono/zod-openapi";
import {
  BlocklistSchema,
  CreateSourceSchema,
  ManualBatchResultSchema,
  ManualRefusalSchema,
  SourceViewSchema,
  UpdateSourceSchema,
} from "@willy/shared";
import { AddManualBatchSchema, AddManualCompanySchema } from "@willy/shared/manual";
import type { Db } from "../db/client";
import { settings } from "../db/schema";
import {
  ErrorSchema,
  InvalidRequestSchema,
  invalidRequestResponse,
  newRouter,
  type SessionEnv,
} from "../http";
import { asOfHeader } from "../live/as-of";
import { touch } from "../live/touch";
import { readBlocklist } from "./blocklist";
import { addManualBatch, addManualCompany } from "./manual";
import {
  createListSource,
  deleteSource,
  listSources,
  SourceConfigError,
  SourceNameTakenError,
  updateSource,
} from "./repo";

const BLOCKLIST_KEY = "domainBlocklist";

const ParamsSchema = z.object({ id: z.uuid() });
const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});
const notFound = json("Source not found", ErrorSchema);
const ManualPipelineRefusalSchema = z.object({
  error: z.literal("manual_pipeline"),
  reason: z.string(),
});
const manualConflict = json(
  "Only the Manual source takes companies by hand (not_manual), or the Manual pipeline did not finish the add (manual_pipeline)",
  z.union([ErrorSchema, ManualPipelineRefusalSchema]),
);
const nameTaken = json("Name already taken", ErrorSchema);

const listRoute = createRoute({
  method: "get",
  path: "/sources",
  responses: { 200: json("Sources with their last run", z.array(SourceViewSchema)) },
});

const createSourceRoute = createRoute({
  method: "post",
  path: "/sources",
  request: { body: body(CreateSourceSchema) },
  responses: {
    201: json("Created", SourceViewSchema),
    400: invalidRequestResponse,
    409: nameTaken,
  },
});

const updateRoute = createRoute({
  method: "put",
  path: "/sources/{id}",
  request: { params: ParamsSchema, body: body(UpdateSourceSchema) },
  responses: {
    200: json("Updated", SourceViewSchema),
    400: invalidRequestResponse,
    404: notFound,
    409: nameTaken,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/sources/{id}",
  request: { params: ParamsSchema },
  responses: {
    204: { description: "Deleted" },
    400: invalidRequestResponse,
    404: notFound,
    409: json("Seeded sources cannot be deleted", ErrorSchema),
  },
});

const addCompanyRoute = createRoute({
  method: "post",
  path: "/sources/{id}/companies",
  request: { params: ParamsSchema, body: body(AddManualCompanySchema) },
  responses: {
    201: json("Company added", z.object({ companyId: z.uuid(), runId: z.uuid() })),
    400: json(
      "Request failed validation, or the domain was refused",
      z.union([InvalidRequestSchema, ManualRefusalSchema]),
    ),
    404: notFound,
    409: manualConflict,
  },
});

const addBatchRoute = createRoute({
  method: "post",
  path: "/sources/{id}/companies/batch",
  request: { params: ParamsSchema, body: body(AddManualBatchSchema) },
  responses: {
    200: json("What came of each distinct entry", ManualBatchResultSchema),
    400: invalidRequestResponse,
    404: notFound,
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

/** Dashboard routes for sources and the global domain blocklist. */
export function sourceRoutes(db: Db, now: () => Date = () => new Date()) {
  const router = newRouter<SessionEnv>();
  router.use("/sources", asOfHeader(db));
  return router

    .openapi(listRoute, async (c) => c.json(await listSources(db), 200))

    .openapi(createSourceRoute, async (c) => {
      try {
        return c.json(await createListSource(db, c.req.valid("json")), 201);
      } catch (err) {
        if (err instanceof SourceNameTakenError) return c.json({ error: "name_taken" }, 409);
        throw err;
      }
    })

    .openapi(updateRoute, async (c) => {
      try {
        const updated = await updateSource(db, c.req.valid("param").id, c.req.valid("json"), now());
        if (!updated) return c.json({ error: "not_found" }, 404);
        return c.json(updated, 200);
      } catch (err) {
        if (err instanceof SourceNameTakenError) return c.json({ error: "name_taken" }, 409);
        if (err instanceof SourceConfigError) {
          return c.json({ error: "invalid_request" as const, issues: err.issues }, 400);
        }
        throw err;
      }
    })

    .openapi(deleteRoute, async (c) => {
      const outcome = await deleteSource(db, c.req.valid("param").id);
      if (outcome === "missing") return c.json({ error: "not_found" }, 404);
      if (outcome === "seeded") return c.json({ error: "seeded_source" }, 409);
      return c.body(null, 204);
    })

    .openapi(addCompanyRoute, async (c) => {
      const sourceId = c.req.valid("param").id;
      const userId = c.var.user.id;
      const outcome = await addManualCompany(
        db,
        sourceId,
        c.req.valid("json").domain,
        userId,
        now(),
      );
      if (outcome === "missing") return c.json({ error: "not_found" }, 404);
      if (outcome === "not_manual") return c.json({ error: "not_manual" }, 409);
      if ("manualPipeline" in outcome) {
        const reason = outcome.manualPipeline;
        return c.json({ error: "manual_pipeline" as const, reason }, 409);
      }
      if (!outcome.added) {
        return c.json({ error: "refused" as const, issues: [outcome.issue] }, 400);
      }
      const { runId, companyId } = outcome;
      c.var.log.debug({ sourceId, runId, companyId, userId }, "manual add");
      return c.json({ companyId, runId }, 201);
    })

    .openapi(addBatchRoute, async (c) => {
      const sourceId = c.req.valid("param").id;
      const userId = c.var.user.id;
      const { entries } = c.req.valid("json");
      const outcome = await addManualBatch(db, sourceId, entries, userId, now());
      if (outcome === "missing") return c.json({ error: "not_found" }, 404);
      if (outcome === "not_manual") return c.json({ error: "not_manual" }, 409);
      if ("manualPipeline" in outcome) {
        const reason = outcome.manualPipeline;
        return c.json({ error: "manual_pipeline" as const, reason }, 409);
      }
      const added = outcome.results.filter((r) => r.outcome === "added").length;
      c.var.log.debug(
        { sourceId, userId, entries: outcome.results.length, added },
        "manual batch add",
      );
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
