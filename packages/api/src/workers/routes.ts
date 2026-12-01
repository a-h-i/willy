import { createRoute, z } from "@hono/zod-openapi";
import { WorkerSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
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

/** Dashboard routes for managing worker tokens. */
export function workerRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter()

    .openapi(listWorkersRoute, async (c) => c.json(await listWorkers(db, now()), 200))

    .openapi(revokeWorkerRoute, async (c) => {
      const { id } = c.req.valid("param");
      if (!(await revokeWorker(db, id))) return c.json({ error: "not_found" }, 404);
      return c.body(null, 204);
    });
}
