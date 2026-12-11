import { createRoute, z } from "@hono/zod-openapi";
import {
  NewWorkerSchema,
  OfferedCapabilitySchema,
  WorkerSchema,
  WorkerTokenSchema,
} from "@willy/shared";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { asOfHeader } from "../live/as-of";
import { recordWorkerSessionsEnded, WorkerSessionEnd } from "../metrics";
import { listOfferedCapabilities } from "./offers";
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

const listCapabilitiesRoute = createRoute({
  method: "get",
  path: "/workers/capabilities",
  responses: {
    200: {
      description: "Every tool and model a worker has offered, by capability",
      content: { "application/json": { schema: z.array(OfferedCapabilitySchema) } },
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

/** Dashboard routes for managing worker tokens. */
export function workerRoutes(db: Db, now: () => Date = () => new Date()) {
  const router = newRouter<SessionEnv>();
  router.use("/workers", asOfHeader(db));
  return router
    .openapi(listWorkersRoute, async (c) => c.json(await listWorkers(db, now()), 200))

    .openapi(listCapabilitiesRoute, async (c) =>
      c.json(await listOfferedCapabilities(db, now()), 200),
    )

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
}
