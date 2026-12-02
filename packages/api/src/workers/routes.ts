import { createRoute, z } from "@hono/zod-openapi";
import {
  NewWorkerSchema,
  WorkerReportSchema,
  WorkerSchema,
  WorkerTokenSchema,
} from "@willy/shared";
import { bodyLimit } from "hono/body-limit";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { type IssueRecorder, noIssues } from "../issues/record";
import { recordWorkerSessionsEnded, WorkerSessionEnd } from "../metrics";
import { type WorkerEnv, workerAuth } from "./auth";
import { createWorkerToken, listWorkers, revokeWorker, WorkerNameTakenError } from "./tokens";

const WorkerIdParamsSchema = z.object({ id: z.uuid() });

const listWorkersRoute = createRoute({
  method: "get",
  path: "/workers",
  responses: {
    200: {
      description: "All workers, revoked included",
      content: { "application/json": { schema: z.array(WorkerSchema) } },
    },
  },
});

const createWorkerRoute = createRoute({
  method: "post",
  path: "/workers",
  request: {
    body: { content: { "application/json": { schema: NewWorkerSchema } }, required: true },
  },
  responses: {
    201: {
      description: "The worker and its token, shown once",
      content: { "application/json": { schema: WorkerTokenSchema } },
    },
    400: invalidRequestResponse,
    409: {
      description: "A worker with this name exists",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const revokeWorkerRoute = createRoute({
  method: "post",
  path: "/workers/{id}/revoke",
  request: { params: WorkerIdParamsSchema },
  responses: {
    204: { description: "Worker revoked" },
    400: invalidRequestResponse,
    404: {
      description: "Worker not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const reportWorkerRoute = createRoute({
  method: "post",
  path: "/workers/report",
  request: { body: { content: { "application/json": { schema: WorkerReportSchema } } } },
  responses: {
    204: { description: "Report recorded" },
    400: invalidRequestResponse,
    401: {
      description: "Missing, unknown or revoked worker token",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const MAX_REPORT_BODY_BYTES = 4096;

/** Dashboard routes for managing worker tokens, and the worker-facing report route (bearer auth). */
export function workerRoutes(
  db: Db,
  now: () => Date = () => new Date(),
  { issues = noIssues }: { issues?: IssueRecorder } = {},
) {
  const dashboard = newRouter<SessionEnv>()
    .openapi(listWorkersRoute, async (c) => c.json(await listWorkers(db, now()), 200))

    .openapi(createWorkerRoute, async (c) => {
      try {
        const created = await createWorkerToken(db, c.req.valid("json").name);
        c.var.log.info({ userId: c.var.user.id, workerId: created.id }, "worker token created");
        return c.json(created, 201);
      } catch (err) {
        if (err instanceof WorkerNameTakenError) return c.json({ error: "name_taken" }, 409);
        throw err;
      }
    })

    .openapi(revokeWorkerRoute, async (c) => {
      const { id } = c.req.valid("param");
      const revoked = await revokeWorker(db, id, now());
      if (!revoked) return c.json({ error: "not_found" }, 404);
      if (revoked.sessionsEnded > 0) {
        recordWorkerSessionsEnded(WorkerSessionEnd.Revoked, revoked.sessionsEnded);
        c.var.log.info(
          { workerId: id, sessionsEnded: revoked.sessionsEnded },
          "worker sessions ended by revoke",
        );
      }
      return c.body(null, 204);
    });

  const app = newRouter<WorkerEnv>();
  app.use(
    "/workers/report",
    workerAuth(db),
    bodyLimit({
      maxSize: MAX_REPORT_BODY_BYTES,
      onError: (c) => c.json({ error: "invalid_request", issues: [{ message: "too large" }] }, 400),
    }),
  );
  return app.route("/", dashboard).openapi(reportWorkerRoute, async (c) => {
    const { level, kind, message, capability } = c.req.valid("json");
    const { id, name } = c.var.worker;
    await issues.record({
      level,
      source: "worker",
      kind,
      scope: capability ? `${id}:${capability}` : id,
      message: `worker ${name}: ${message}`,
      detail: capability ? { worker: name, capability } : { worker: name },
    });
    return c.body(null, 204);
  });
}
