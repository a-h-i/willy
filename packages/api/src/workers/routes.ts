import { createRoute, z } from "@hono/zod-openapi";
import { CreateWorkerBodySchema, WorkerSchema, WorkerTokenCreatedSchema } from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { createWorkerToken, listWorkers, revokeWorker, WorkerNameTakenError } from "./tokens";

const WorkerIdParamsSchema = z.object({ id: z.uuid() });

const createWorkerRoute = createRoute({
  method: "post",
  path: "/workers",
  request: {
    body: { content: { "application/json": { schema: CreateWorkerBodySchema } }, required: true },
  },
  responses: {
    201: {
      description: "Worker created; the token is shown only here",
      content: { "application/json": { schema: WorkerTokenCreatedSchema } },
    },
    400: invalidRequestResponse,
    409: {
      description: "Worker name already taken",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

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
export function workerRoutes(db: Db) {
  return newRouter()

    .openapi(createWorkerRoute, async (c) => {
      const { name } = c.req.valid("json");
      try {
        return c.json(await createWorkerToken(db, name), 201);
      } catch (err) {
        if (err instanceof WorkerNameTakenError) return c.json({ error: "name_taken" }, 409);
        throw err;
      }
    })

    .openapi(listWorkersRoute, async (c) => c.json(await listWorkers(db), 200))

    .openapi(revokeWorkerRoute, async (c) => {
      const { id } = c.req.valid("param");
      if (!(await revokeWorker(db, id))) return c.json({ error: "not_found" }, 404);
      return c.body(null, 204);
    });
}
