import { createRoute, z } from "@hono/zod-openapi";
import {
  IdentifyRequestSchema,
  IdentifyResponseSchema,
  UnsupportedVersionSchema,
  WORKER_PROTOCOL_VERSION,
} from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import type { IssueRecorder } from "../issues/record";
import { LEASE_SECONDS } from "../jobs/queue";
import {
  ProtocolRejection,
  recordProtocolRejection,
  recordWorkerSessionsEnded,
  WorkerSessionEnd,
} from "../metrics";
import { type WorkerEnv, workerAuth } from "./auth";
import { closeSession, HEARTBEAT_SECONDS, openSession } from "./sessions";

const MAX_IDENTIFY_BODY_BYTES = 256 * 1024;

const unauthorized = {
  description: "Missing, unknown or revoked worker token",
  content: { "application/json": { schema: ErrorSchema } },
};

const identifyRoute = createRoute({
  method: "post",
  path: "/workers/session",
  request: {
    body: { content: { "application/json": { schema: IdentifyRequestSchema } }, required: true },
  },
  responses: {
    201: {
      description: "A new session for this worker process",
      content: { "application/json": { schema: IdentifyResponseSchema } },
    },
    400: invalidRequestResponse,
    401: unauthorized,
    426: {
      description: "The API does not serve this protocol version",
      content: { "application/json": { schema: UnsupportedVersionSchema } },
    },
  },
});

const closeRoute = createRoute({
  method: "delete",
  path: "/workers/session/{id}",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    204: { description: "The session has ended" },
    401: unauthorized,
    404: {
      description: "No session of this token has this id",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

/** Answers 426 when the body's `protocolVersion` is an integer this API does not serve. */
const protocolVersionGate = createMiddleware<WorkerEnv>(async (c, next) => {
  const body: unknown = await c.req.json().catch(() => undefined);
  const version =
    typeof body === "object" && body !== null
      ? (body as { protocolVersion?: unknown }).protocolVersion
      : undefined;
  if (Number.isInteger(version) && version !== WORKER_PROTOCOL_VERSION) {
    c.var.log.warn({ workerId: c.var.worker.id, protocolVersion: version }, "unsupported_version");
    recordProtocolRejection(ProtocolRejection.UnsupportedVersion);
    return c.json({ error: "unsupported_version", supported: [WORKER_PROTOCOL_VERSION] }, 426);
  }
  await next();
});

/** Worker session routes (bearer auth): identify opens a session, close ends it. */
export function sessionRoutes(
  db: Db,
  now: () => Date = () => new Date(),
  {
    heartbeatSeconds = HEARTBEAT_SECONDS,
    leaseSeconds = LEASE_SECONDS,
  }: {
    heartbeatSeconds?: number;
    leaseSeconds?: number;
    logger?: Logger;
    issues?: IssueRecorder;
  } = {},
) {
  const app = newRouter<WorkerEnv>();
  app.use("/workers/session/:id", workerAuth(db));
  app.use(
    "/workers/session",
    workerAuth(db),
    bodyLimit({
      maxSize: MAX_IDENTIFY_BODY_BYTES,
      onError: (c) => c.json({ error: "invalid_request", issues: [{ message: "too large" }] }, 400),
    }),
    protocolVersionGate,
  );

  return app
    .openapi(identifyRoute, async (c) => {
      const identify = c.req.valid("json");
      const workerId = c.var.worker.id;
      const opened = await openSession(db, workerId, identify, now(), heartbeatSeconds);
      if (opened === "revoked") return c.json({ error: "unauthorized" }, 401);
      c.var.log.info(
        {
          workerId,
          sessionId: opened.id,
          instance: identify.instance,
          buildVersion: identify.buildVersion,
          protocolVersion: identify.protocolVersion,
        },
        "worker session started",
      );
      return c.json(
        {
          sessionId: opened.id,
          protocolVersion: WORKER_PROTOCOL_VERSION,
          heartbeatSeconds,
          leaseSeconds,
          expiresAt: opened.expiresAt.toISOString(),
        },
        201,
      );
    })

    .openapi(closeRoute, async (c) => {
      const { id } = c.req.valid("param");
      const workerId = c.var.worker.id;
      const closed = await closeSession(db, workerId, id, now());
      if (closed === "unknown") {
        c.var.log.debug({ workerId, sessionId: id }, "unknown_session");
        recordProtocolRejection(ProtocolRejection.UnknownSession);
        return c.json({ error: "unknown_session" }, 404);
      }
      if (closed === "closed") {
        recordWorkerSessionsEnded(WorkerSessionEnd.Closed, 1);
        c.var.log.info({ workerId, sessionId: id }, "worker session closed");
      }
      return c.body(null, 204);
    });
}
