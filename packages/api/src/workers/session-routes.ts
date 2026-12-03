import { createRoute, z } from "@hono/zod-openapi";
import {
  ClaimedJobSchema,
  ClaimRequestSchema,
  HeartbeatResponseSchema,
  IdentifyRequestSchema,
  IdentifyResponseSchema,
  SESSION_HEADER,
  UndeclaredCapabilitySchema,
  UnsupportedVersionSchema,
  WORKER_PROTOCOL_VERSION,
  WorkerReportSchema,
} from "@willy/shared";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import type { Db } from "../db/client";
import { stepChecked, stepNeeded } from "../flows/steps";
import {
  ErrorSchema,
  InvalidRequestSchema,
  invalidRequestResponse,
  newRouter,
  type WorkerSessionEnv,
} from "../http";
import { type IssueRecorder, noIssues, recordExpiredLeases } from "../issues/record";
import { recordAttempt } from "../jobs/attempts";
import { claimLeases, LEASE_SECONDS, reapExpired } from "../jobs/queue";
import {
  isJobType,
  JobOutcome,
  ProtocolRejection,
  recordJobFinished,
  recordProtocolRejection,
  recordWorkerSessionsEnded,
  WorkerSessionEnd,
} from "../metrics";
import { type WorkerEnv, workerAuth } from "./auth";
import {
  beatSession,
  closeSession,
  findSession,
  heartbeatSecondsFor,
  openSession,
} from "./sessions";

const MAX_IDENTIFY_BODY_BYTES = 256 * 1024;
const MAX_REPORT_BODY_BYTES = 4096;
const POLL_INTERVAL_MS = 1000;
/** Passes a claim runs at once, past its deadline too, after a pass that only skipped steps. */
const MAX_SKIP_PASSES = 5;

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});

const unauthorized = json("Missing, unknown or revoked worker token", ErrorSchema);
const unknownSession = json("No session of this token has this id", ErrorSchema);
const sessionExpired = json("The session has ended or expired", ErrorSchema);
const SessionParamsSchema = z.object({ id: z.string() });

const identifyRoute = createRoute({
  method: "post",
  path: "/workers/session",
  request: {
    body: { content: { "application/json": { schema: IdentifyRequestSchema } }, required: true },
  },
  responses: {
    201: json("A new session for this worker process", IdentifyResponseSchema),
    400: invalidRequestResponse,
    401: unauthorized,
    426: json("The API does not serve this protocol version", UnsupportedVersionSchema),
  },
});

const closeRoute = createRoute({
  method: "delete",
  path: "/workers/session/{id}",
  request: { params: SessionParamsSchema },
  responses: {
    204: { description: "The session has ended" },
    401: unauthorized,
    404: unknownSession,
  },
});

const claimRoute = createRoute({
  method: "post",
  path: "/workers/session/{id}/claim",
  request: {
    params: SessionParamsSchema,
    body: { content: { "application/json": { schema: ClaimRequestSchema } }, required: true },
  },
  responses: {
    200: json("Leased jobs, possibly none", z.array(ClaimedJobSchema)),
    400: json(
      "Request failed validation or names a capability the session did not declare",
      z.union([InvalidRequestSchema, UndeclaredCapabilitySchema]),
    ),
    401: unauthorized,
    404: unknownSession,
    410: sessionExpired,
  },
});

const heartbeatRoute = createRoute({
  method: "post",
  path: "/workers/session/{id}/heartbeat",
  request: { params: SessionParamsSchema },
  responses: {
    200: json("Session and its leases extended", HeartbeatResponseSchema),
    401: unauthorized,
    404: unknownSession,
    410: sessionExpired,
  },
});

const reportRoute = createRoute({
  method: "post",
  path: "/workers/session/{id}/report",
  request: {
    params: SessionParamsSchema,
    body: { content: { "application/json": { schema: WorkerReportSchema } } },
  },
  responses: {
    204: { description: "Report recorded" },
    400: invalidRequestResponse,
    401: unauthorized,
    404: unknownSession,
    410: sessionExpired,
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

/** Resolves the token's live session from the path's `id` or the `Willy-Session` header and sets `c.var.session`. */
export function workerSession(db: Db, now: () => Date, from: "path" | "header") {
  return createMiddleware<WorkerSessionEnv>(async (c, next) => {
    const workerId = c.var.worker.id;
    const id = from === "path" ? c.req.param("id") : c.req.header(SESSION_HEADER);
    if (id === undefined) {
      c.var.log.debug({ workerId }, "wrong_phase");
      recordProtocolRejection(ProtocolRejection.WrongPhase);
      return c.json({ error: "wrong_phase", current_phase: "identification" }, 409);
    }
    const session = await findSession(db, workerId, id, now());
    if (session === "unknown") {
      c.var.log.debug({ workerId, sessionId: id }, "unknown_session");
      recordProtocolRejection(ProtocolRejection.UnknownSession);
      return c.json({ error: "unknown_session" }, 404);
    }
    if (session === "expired") {
      c.var.log.debug({ workerId, sessionId: id }, "session_expired");
      recordProtocolRejection(ProtocolRejection.SessionExpired);
      return c.json({ error: "session_expired" }, 410);
    }
    c.set("session", session);
    await next();
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Worker session routes (bearer auth): identify, claim, heartbeat, report and close. */
export function sessionRoutes(
  db: Db,
  now: () => Date = () => new Date(),
  {
    leaseSeconds = LEASE_SECONDS,
    heartbeatSeconds = heartbeatSecondsFor(leaseSeconds),
    issues = noIssues,
  }: { leaseSeconds?: number; heartbeatSeconds?: number; issues?: IssueRecorder } = {},
) {
  const tooLarge = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: (c) => c.json({ error: "invalid_request", issues: [{ message: "too large" }] }, 400),
    });

  const live = newRouter<WorkerSessionEnv>();
  for (const action of ["claim", "heartbeat", "report"]) {
    live.use(`/workers/session/:id/${action}`, workerAuth(db), workerSession(db, now, "path"));
  }
  live.use("/workers/session/:id/report", tooLarge(MAX_REPORT_BODY_BYTES));
  const sessioned = live
    .openapi(claimRoute, async (c) => {
      const { want, with: with_, max, waitSeconds } = c.req.valid("json");
      const { worker, session } = c.var;
      const declared = new Set(session.capabilities);
      const undeclared = [...new Set([...want, ...with_])].filter((cap) => !declared.has(cap));
      if (undeclared.length > 0) {
        c.var.log.debug(
          { workerId: worker.id, sessionId: session.id, capabilities: undeclared },
          "undeclared_capability",
        );
        recordProtocolRejection(ProtocolRejection.UndeclaredCapability);
        return c.json({ error: "undeclared_capability" as const, capabilities: undeclared }, 400);
      }
      const deadline = Date.now() + waitSeconds * 1000;
      let skipPasses = 0;
      for (;;) {
        if (c.req.raw.signal.aborted) return c.json([], 200);
        if (typeof (await findSession(db, worker.id, session.id, now())) === "string") {
          return c.json([], 200);
        }
        await recordExpiredLeases(issues, await reapExpired(db, { now: now() }));
        const { jobs, ended, skipped } = await claimLeases(
          db,
          session,
          want,
          with_,
          max,
          leaseSeconds,
          {
            now: now(),
            needed: (job) => stepNeeded(db, job),
            checks: stepChecked,
            logger: c.var.log,
          },
        );
        for (const attempt of ended) await recordAttempt(issues, attempt, worker.name);
        for (const { id, type } of skipped) {
          c.var.log.debug({ jobId: id, type }, "step skipped");
          if (isJobType(type)) recordJobFinished(type, JobOutcome.Skipped);
        }
        if (jobs.length === 0 && skipped.length > 0 && skipPasses < MAX_SKIP_PASSES) {
          skipPasses++;
          continue;
        }
        const remaining = deadline - Date.now();
        if (jobs.length > 0 || remaining <= 0) {
          c.var.log.debug({ sessionId: session.id, leased: jobs.length }, "claim");
          return c.json(jobs, 200);
        }
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
      }
    })

    .openapi(heartbeatRoute, async (c) => {
      const { session } = c.var;
      const beat = await beatSession(db, session, { now: now(), leaseSeconds });
      if (beat === "expired") {
        c.var.log.debug({ workerId: c.var.worker.id, sessionId: session.id }, "session_expired");
        recordProtocolRejection(ProtocolRejection.SessionExpired);
        return c.json({ error: "session_expired" }, 410);
      }
      c.var.log.debug({ sessionId: session.id, held: beat.held.length }, "heartbeat");
      return c.json(
        {
          expiresAt: beat.expiresAt.toISOString(),
          heartbeatSeconds,
          leaseSeconds,
          held: beat.held,
        },
        200,
      );
    })

    .openapi(reportRoute, async (c) => {
      const { level, kind, message, capability } = c.req.valid("json");
      const { id, name } = c.var.worker;
      const { instance } = c.var.session;
      await issues.record({
        level,
        source: "worker",
        kind,
        scope: capability ? `${id}:${capability}` : id,
        message: `worker ${name}: ${message}`,
        detail: capability ? { worker: name, capability, instance } : { worker: name, instance },
      });
      return c.body(null, 204);
    });

  const app = newRouter<WorkerEnv>();
  app.use("/workers/session/:id", workerAuth(db));
  app.use(
    "/workers/session",
    workerAuth(db),
    tooLarge(MAX_IDENTIFY_BODY_BYTES),
    protocolVersionGate,
  );

  return app
    .openapi(identifyRoute, async (c) => {
      const identify = c.req.valid("json");
      const workerId = c.var.worker.id;
      const opened = await openSession(db, workerId, identify, now(), leaseSeconds);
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
    })
    .route("/", sessioned);
}
