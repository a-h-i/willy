import { createRoute, z } from "@hono/zod-openapi";
import { WorkerReportSchema, WorkerSchema } from "@willy/shared";
import { bodyLimit } from "hono/body-limit";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { type IssueRecorder, noIssues } from "../issues/record";
import { type WorkerEnv, workerAuth } from "./auth";
import { listWorkers, revokeWorker } from "./tokens";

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
  const app = newRouter<WorkerEnv>();
  app.use(
    "/workers/report",
    workerAuth(db),
    bodyLimit({
      maxSize: MAX_REPORT_BODY_BYTES,
      onError: (c) => c.json({ error: "invalid_request", issues: [{ message: "too large" }] }, 400),
    }),
  );
  return app

    .openapi(listWorkersRoute, async (c) => c.json(await listWorkers(db, now()), 200))

    .openapi(revokeWorkerRoute, async (c) => {
      const { id } = c.req.valid("param");
      if (!(await revokeWorker(db, id))) return c.json({ error: "not_found" }, 404);
      return c.body(null, 204);
    })

    .openapi(reportWorkerRoute, async (c) => {
      const { level, kind, message } = c.req.valid("json");
      const { id, name } = c.var.worker;
      await issues.record({
        level,
        source: "worker",
        kind,
        scope: id,
        message: `worker ${name}: ${message}`,
        detail: { worker: name },
      });
      return c.body(null, 204);
    });
}
