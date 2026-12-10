import { createRoute, z } from "@hono/zod-openapi";
import {
  EntityParamsSchema,
  type PipelineDoc,
  PipelineSummarySchema,
  pipelineDocSchemaFor,
  RunViewSchema,
  PipelineDetailSchema as SharedPipelineDetailSchema,
  SavePipelineRequestSchema as SharedSavePipelineRequestSchema,
  StartedRunSchema,
  StartRunRequestSchema,
} from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { createPipeline, listPipelines, readPipeline, savePipeline } from "./pipelines";
import { nodeTypes } from "./registry";
import { startRun } from "./run";
import { entityRuns } from "./timeline";

// The graph's JSON config is recursive, which the OpenAPI generator cannot walk; it is documented as an object.
const DocShape = z.custom<PipelineDoc>().openapi({ type: "object" });
const DocSchema = DocShape.superRefine((doc, ctx) => {
  const checked = pipelineDocSchemaFor(nodeTypes()).safeParse(doc);
  if (checked.success) return;
  for (const { path, message } of checked.error.issues)
    ctx.addIssue({ code: "custom", path, message });
});
const SavePipelineRequestSchema = SharedSavePipelineRequestSchema.extend({ doc: DocSchema });
const PipelineDetailSchema = SharedPipelineDetailSchema.extend({ doc: DocShape });

const IdParamsSchema = z.object({ id: z.uuid() });
const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});
const notFound = json("Not found", ErrorSchema);

const listPipelinesRoute = createRoute({
  method: "get",
  path: "/pipelines",
  responses: { 200: json("Pipelines with their latest version", z.array(PipelineSummarySchema)) },
});

const createPipelineRoute = createRoute({
  method: "post",
  path: "/pipelines",
  request: { body: body(SavePipelineRequestSchema) },
  responses: {
    201: json("Created at version 1", PipelineDetailSchema),
    400: invalidRequestResponse,
  },
});

const readPipelineRoute = createRoute({
  method: "get",
  path: "/pipelines/{id}",
  request: { params: IdParamsSchema },
  responses: {
    200: json("The pipeline", PipelineDetailSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const savePipelineRoute = createRoute({
  method: "put",
  path: "/pipelines/{id}",
  request: { params: IdParamsSchema, body: body(SavePipelineRequestSchema) },
  responses: {
    200: json("Saved as a new version", PipelineDetailSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const startRunRoute = createRoute({
  method: "post",
  path: "/pipelines/{id}/runs",
  request: { params: IdParamsSchema, body: body(StartRunRequestSchema) },
  responses: {
    201: json("Run started", StartedRunSchema),
    400: invalidRequestResponse,
    404: notFound,
    409: json("A run of this pipeline is already running on the entity", ErrorSchema),
  },
});

const timelineRoute = createRoute({
  method: "get",
  path: "/entities/{type}/{id}/runs",
  request: { params: EntityParamsSchema },
  responses: {
    200: json("The entity's runs, newest first", z.array(RunViewSchema)),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const companyExists = async (db: Db, id: string) =>
  (await db.select({ id: companies.id }).from(companies).where(eq(companies.id, id))).length > 0;

/** Dashboard routes for pipelines, their versions and runs. */
export function engineRoutes(db: Db, now: () => Date = () => new Date()) {
  const router = newRouter<SessionEnv>();
  return router
    .openapi(listPipelinesRoute, async (c) => c.json(await listPipelines(db), 200))

    .openapi(createPipelineRoute, async (c) => {
      const input = c.req.valid("json");
      const id = await createPipeline(db, input, now());
      const created = await readPipeline(db, id);
      if (!created) throw new Error("created pipeline not found");
      return c.json(created, 201);
    })

    .openapi(readPipelineRoute, async (c) => {
      const pipeline = await readPipeline(db, c.req.valid("param").id);
      if (!pipeline) return c.json({ error: "not_found" }, 404);
      return c.json(pipeline, 200);
    })

    .openapi(savePipelineRoute, async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      if (!(await savePipeline(db, id, input, now()))) return c.json({ error: "not_found" }, 404);
      const saved = await readPipeline(db, id);
      if (!saved) throw new Error("saved pipeline not found");
      return c.json(saved, 200);
    })

    .openapi(startRunRoute, async (c) => {
      const { id: pipelineId } = c.req.valid("param");
      const { entity } = c.req.valid("json");
      const userId = c.var.user.id;
      const outcome = await db.transaction(async (tx) => {
        const [company] = await tx
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, entity.id));
        if (!company) return { skipped: "unknown_entity" as const };
        return startRun(
          tx,
          { pipelineId, entity, trigger: { kind: "click", userId } },
          { now: now(), logger: c.var.log },
        );
      });
      if ("runId" in outcome) {
        c.var.log.debug({ pipelineId, runId: outcome.runId, userId }, "run started by click");
        return c.json({ runId: outcome.runId }, 201);
      }
      if (outcome.skipped === "active_run") return c.json({ error: "active_run" }, 409);
      return c.json({ error: "not_found" }, 404);
    })

    .openapi(timelineRoute, async (c) => {
      const { type, id } = c.req.valid("param");
      if (!(await companyExists(db, id))) return c.json({ error: "not_found" }, 404);
      return c.json(await entityRuns(db, { type, id }, now()), 200);
    });
}
