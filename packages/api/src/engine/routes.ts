import { createRoute, z } from "@hono/zod-openapi";
import {
  ApprovalDecisionRequestSchema,
  ApprovalOutcomeSchema,
  ApprovalsQuerySchema,
  ApprovalsSchema,
  CountsQuerySchema,
  EntityParamsSchema,
  type JsonValue,
  NodeIdSchema,
  PipelineCountsSchema,
  type PipelineDoc,
  PipelineListItemSchema,
  PipelineRunsPageSchema,
  PipelineRunsQuerySchema,
  PipelineVersionParamsSchema,
  PipelineVersionSchema,
  pipelineDocSchemaFor,
  RunDetailNodeSchema,
  RunEvidenceSchema,
  RunViewSchema,
  EntityViewSchema as SharedEntityViewSchema,
  PipelineDetailSchema as SharedPipelineDetailSchema,
  RunDetailSchema as SharedRunDetailSchema,
  SavePipelineRequestSchema as SharedSavePipelineRequestSchema,
  UserFindingRequestSchema as SharedUserFindingRequestSchema,
  StartedRunSchema,
  StartRunRequestSchema,
  TimelineQuerySchema,
  UserFindingCreatedSchema,
  UserFindingValueSchema,
  ViewFindingSchema,
} from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies } from "../db/schema";
import {
  ChangedSinceSchema,
  ErrorSchema,
  invalidRequestResponse,
  newRouter,
  type SessionEnv,
} from "../http";
import { addUserFinding, setFlag } from "./evidence";
import { decideApproval, listApprovals } from "./nodes/approval";
import {
  createPipeline,
  listPipelines,
  readPipeline,
  readPipelineVersion,
  savePipeline,
} from "./pipelines";
import { nodeTypes } from "./registry";
import { startRun, stopByPerson } from "./run";
import { entityRuns, pipelineCounts, pipelineRuns, runDetail } from "./run-views";
import { currentView } from "./view";

// The graph's JSON config is recursive, which the OpenAPI generator cannot walk; it is documented as an object.
const DocShape = z.custom<PipelineDoc>().openapi({ type: "object" });
const DocSchema = DocShape.transform((doc, ctx) => {
  const checked = pipelineDocSchemaFor(nodeTypes()).safeParse(doc);
  if (checked.success) return checked.data;
  for (const { path, message } of checked.error.issues)
    ctx.addIssue({ code: "custom", path, message });
  return z.NEVER;
});
const SavePipelineRequestSchema = SharedSavePipelineRequestSchema.extend({ doc: DocSchema });
const PipelineDetailSchema = SharedPipelineDetailSchema.extend({ doc: DocShape });

const UserFindingValueField = z
  .custom<JsonValue>()
  .transform((value, ctx) => {
    const checked = UserFindingValueSchema.safeParse(value);
    if (checked.success) return checked.data;
    for (const { path, message } of checked.error.issues)
      ctx.addIssue({ code: "custom", path, message });
    return z.NEVER;
  })
  .openapi({ type: ["string", "number", "boolean", "object", "array", "null"] });
const UserFindingRequestSchema = SharedUserFindingRequestSchema.extend({
  value: UserFindingValueField,
});
const EntityViewSchema = SharedEntityViewSchema.extend({
  findings: z.record(z.string(), ViewFindingSchema.extend({ value: z.unknown() })),
});

const RunDetailSchema = SharedRunDetailSchema.extend({
  nodes: z.array(
    RunDetailNodeSchema.extend({
      evidence: z.array(RunEvidenceSchema.extend({ value: z.unknown() })),
    }),
  ),
});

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
  responses: { 200: json("Pipelines with their latest version", z.array(PipelineListItemSchema)) },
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

const readVersionRoute = createRoute({
  method: "get",
  path: "/pipelines/{id}/versions/{version}",
  request: { params: PipelineVersionParamsSchema },
  responses: {
    200: json("The version's graph", PipelineVersionSchema.extend({ doc: DocShape })),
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
    409: json("A newer version than basedOn exists (changed_since)", ChangedSinceSchema),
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
    409: json(
      "A run of this pipeline is already running on the entity (active_run), or the pipeline has trigger nodes but no click (no_click_trigger)",
      ErrorSchema,
    ),
  },
});

const countsRoute = createRoute({
  method: "get",
  path: "/pipelines/{id}/counts",
  request: { params: IdParamsSchema, query: CountsQuerySchema },
  responses: {
    200: json("The version's nodes in flow order with their run counts", PipelineCountsSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const pipelineRunsRoute = createRoute({
  method: "get",
  path: "/pipelines/{id}/runs",
  request: { params: IdParamsSchema, query: PipelineRunsQuerySchema },
  responses: {
    200: json("A page of the pipeline's runs, newest first", PipelineRunsPageSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const runRoute = createRoute({
  method: "get",
  path: "/runs/{id}",
  request: { params: IdParamsSchema },
  responses: {
    200: json("The run with its nodes' results in flow order", RunDetailSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const stopRunRoute = createRoute({
  method: "post",
  path: "/runs/{id}/stop",
  request: { params: IdParamsSchema },
  responses: {
    204: { description: "Stopped: its queued jobs cancelled and its open nodes closed" },
    400: invalidRequestResponse,
    404: notFound,
    409: json("The run is not running (not_running)", ErrorSchema),
  },
});

const approvalsRoute = createRoute({
  method: "get",
  path: "/approvals",
  request: { query: ApprovalsQuerySchema },
  responses: {
    200: json(
      "The oldest pending approvals, at most 100, of every run or of the run and node asked for, and how many are pending",
      ApprovalsSchema,
    ),
    400: invalidRequestResponse,
  },
});

const decideRoute = createRoute({
  method: "post",
  path: "/runs/{id}/nodes/{nodeId}/decision",
  request: {
    params: z.object({ id: z.uuid(), nodeId: NodeIdSchema }),
    body: body(ApprovalDecisionRequestSchema),
  },
  responses: {
    200: json("Decided: the approval's outcome", ApprovalOutcomeSchema),
    400: invalidRequestResponse,
    404: notFound,
    409: json("The approval is not waiting for a decision (not_waiting)", ErrorSchema),
  },
});

const timelineRoute = createRoute({
  method: "get",
  path: "/entities/{type}/{id}/runs",
  request: { params: EntityParamsSchema, query: TimelineQuerySchema },
  responses: {
    200: json("The entity's newest runs up to the limit, newest first", z.array(RunViewSchema)),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const viewRoute = createRoute({
  method: "get",
  path: "/entities/{type}/{id}/view",
  request: { params: EntityParamsSchema },
  responses: {
    200: json("The entity's current finding of each kind", EntityViewSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const addEvidenceRoute = createRoute({
  method: "post",
  path: "/entities/{type}/{id}/evidence",
  request: { params: EntityParamsSchema, body: body(UserFindingRequestSchema) },
  responses: {
    201: json("Stored as the person's finding", UserFindingCreatedSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const flagRoute = (method: "put" | "delete") =>
  createRoute({
    method,
    path: "/evidence/{id}/flag",
    request: { params: IdParamsSchema },
    responses: { 204: { description: "Done" }, 400: invalidRequestResponse, 404: notFound },
  });
const flagEvidenceRoute = flagRoute("put");
const unflagEvidenceRoute = flagRoute("delete");

const companyExists = async (db: Db, id: string) =>
  (await db.select({ id: companies.id }).from(companies).where(eq(companies.id, id))).length > 0;

/** Dashboard routes for pipelines, their versions and runs. */
export function engineRoutes(db: Db, now: () => Date = () => new Date()) {
  const router = newRouter<SessionEnv>();
  return router
    .openapi(listPipelinesRoute, async (c) => c.json(await listPipelines(db, now()), 200))

    .openapi(createPipelineRoute, async (c) => {
      const input = c.req.valid("json");
      const outcome = await createPipeline(db, input, now());
      if ("issues" in outcome) {
        return c.json({ error: "invalid_request" as const, issues: outcome.issues }, 400);
      }
      const created = await readPipeline(db, outcome.id);
      if (!created) throw new Error("created pipeline not found");
      return c.json(created, 201);
    })

    .openapi(readPipelineRoute, async (c) => {
      const pipeline = await readPipeline(db, c.req.valid("param").id);
      if (!pipeline) return c.json({ error: "not_found" }, 404);
      return c.json(pipeline, 200);
    })

    .openapi(readVersionRoute, async (c) => {
      const { id, version } = c.req.valid("param");
      const found = await readPipelineVersion(db, id, version);
      if (!found) return c.json({ error: "not_found" }, 404);
      return c.json(found, 200);
    })

    .openapi(savePipelineRoute, async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      const outcome = await savePipeline(db, id, input, now());
      if (outcome === "not_found") return c.json({ error: "not_found" }, 404);
      if (outcome !== "saved" && "error" in outcome) return c.json(outcome, 409);
      if (outcome !== "saved") {
        return c.json({ error: "invalid_request" as const, issues: outcome.issues }, 400);
      }
      const saved = await readPipeline(db, id);
      if (!saved) throw new Error("saved pipeline not found");
      return c.json(saved, 200);
    })

    .openapi(startRunRoute, async (c) => {
      const { id: pipelineId } = c.req.valid("param");
      const { entity } = c.req.valid("json");
      const userId = c.var.user.id;
      const outcome = await db.transaction(async (tx) => {
        if (entity) {
          const [company] = await tx
            .select({ id: companies.id })
            .from(companies)
            .where(eq(companies.id, entity.id));
          if (!company) return { skipped: "unknown_entity" as const };
        }
        return startRun(
          tx,
          { pipelineId, entity: entity ?? null, trigger: { kind: "click", userId } },
          { now: now(), logger: c.var.log },
        );
      });
      if ("runId" in outcome) {
        c.var.log.debug({ pipelineId, runId: outcome.runId, userId }, "run started by click");
        return c.json({ runId: outcome.runId }, 201);
      }
      if (outcome.skipped === "active_run") return c.json({ error: "active_run" }, 409);
      if (outcome.skipped === "no_trigger") return c.json({ error: "no_click_trigger" }, 409);
      return c.json({ error: "not_found" }, 404);
    })

    .openapi(countsRoute, async (c) => {
      const counts = await pipelineCounts(
        db,
        c.req.valid("param").id,
        c.req.valid("query").version,
        now(),
      );
      if (!counts) return c.json({ error: "not_found" }, 404);
      return c.json(counts, 200);
    })

    .openapi(pipelineRunsRoute, async (c) => {
      const page = await pipelineRuns(db, c.req.valid("param").id, c.req.valid("query"), now());
      if (!page) return c.json({ error: "not_found" }, 404);
      return c.json(page, 200);
    })

    .openapi(runRoute, async (c) => {
      const run = await runDetail(db, c.req.valid("param").id, now());
      if (!run) return c.json({ error: "not_found" }, 404);
      return c.json(run, 200);
    })

    .openapi(stopRunRoute, async (c) => {
      const { id: runId } = c.req.valid("param");
      const userId = c.var.user.id;
      const outcome = await db.transaction((tx) => stopByPerson(tx, runId, { now: now() }));
      if (outcome === "not_found") return c.json({ error: "not_found" }, 404);
      if (outcome === "not_running") return c.json({ error: "not_running" }, 409);
      c.var.log.info({ runId, userId }, "run stopped by a person");
      return c.body(null, 204);
    })

    .openapi(approvalsRoute, async (c) =>
      c.json(await listApprovals(db, c.req.valid("query")), 200),
    )

    .openapi(decideRoute, async (c) => {
      const { id: runId, nodeId } = c.req.valid("param");
      const { decision, note } = c.req.valid("json");
      const userId = c.var.user.id;
      const outcome = await db.transaction((tx) =>
        decideApproval(
          tx,
          { runId, nodeId, decision, note, userId, via: "dashboard" },
          { now: now(), logger: c.var.log },
        ),
      );
      if (outcome === "not_found") return c.json({ error: "not_found" }, 404);
      if (outcome === "not_waiting") return c.json({ error: "not_waiting" }, 409);
      c.var.log.info({ runId, nodeId, userId, decision }, "approval decided");
      return c.json(outcome.decided, 200);
    })

    .openapi(timelineRoute, async (c) => {
      const { type, id } = c.req.valid("param");
      const { limit } = c.req.valid("query");
      if (!(await companyExists(db, id))) return c.json({ error: "not_found" }, 404);
      return c.json(await entityRuns(db, { type, id }, now(), limit), 200);
    })

    .openapi(viewRoute, async (c) => {
      const { type, id } = c.req.valid("param");
      if (!(await companyExists(db, id))) return c.json({ error: "not_found" }, 404);
      return c.json(await currentView(db, { type, id }), 200);
    })

    .openapi(addEvidenceRoute, async (c) => {
      const { type, id } = c.req.valid("param");
      if (!(await companyExists(db, id))) return c.json({ error: "not_found" }, 404);
      const userId = c.var.user.id;
      const evidenceId = await addUserFinding(db, { type, id }, c.req.valid("json"), userId, now());
      c.var.log.debug({ entityId: id, evidenceId, userId }, "user finding stored");
      return c.json({ evidenceId }, 201);
    })

    .openapi(flagEvidenceRoute, async (c) => {
      if (!(await setFlag(db, c.req.valid("param").id, true))) {
        return c.json({ error: "not_found" }, 404);
      }
      return c.body(null, 204);
    })

    .openapi(unflagEvidenceRoute, async (c) => {
      if (!(await setFlag(db, c.req.valid("param").id, false))) {
        return c.json({ error: "not_found" }, 404);
      }
      return c.body(null, 204);
    });
}
