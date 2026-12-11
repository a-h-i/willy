import { createRoute, z } from "@hono/zod-openapi";
import { JOBS } from "@willy/shared";
import {
  FailRequestSchema,
  ReleaseRequestSchema,
  ResultRequestSchema,
  WrongPhaseSchema,
} from "@willy/shared/engine";
import { type Logger, silentLogger } from "@willy/shared/log";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type WorkerSessionEnv } from "../http";
import { errorMessage, type IssueRecorder, noIssues } from "../issues/record";
import { isJobType, JobOutcome, recordJobFinished } from "../metrics";
import { workerAuth } from "../workers/auth";
import { workerSession } from "../workers/session-routes";
import { type AfterCommit, type Applier, appliers, runAfterCommit } from "./appliers";
import { recordAttempt } from "./attempts";
import { complete, enqueue, fail, InvalidResultError, release } from "./queue";

const JobParamsSchema = z.object({ id: z.uuid() });
const PingBodySchema = z.object({ message: z.string() });

const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});
const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const leaseLost = json(
  "The lease is not held by this session, or the request names no session",
  z.union([ErrorSchema, WrongPhaseSchema]),
);
const unauthorized = json("Missing or invalid worker token", ErrorSchema);
const unknownSession = json("No session of this token has this id", ErrorSchema);
const sessionExpired = json("The session has ended or expired", ErrorSchema);
const sessionErrors = { 401: unauthorized, 404: unknownSession, 410: sessionExpired };

const completeRoute = createRoute({
  method: "post",
  path: "/jobs/{id}/complete",
  request: { params: JobParamsSchema, body: body(ResultRequestSchema) },
  responses: {
    204: { description: "Result applied, job done" },
    400: invalidRequestResponse,
    ...sessionErrors,
    409: leaseLost,
    422: json(
      "Result does not match the job's schema",
      z.object({ error: z.string(), detail: z.string() }),
    ),
    500: json("Applying the result failed; the job stays leased", ErrorSchema),
  },
});

const failRoute = createRoute({
  method: "post",
  path: "/jobs/{id}/fail",
  request: { params: JobParamsSchema, body: body(FailRequestSchema) },
  responses: {
    204: { description: "Attempt ended" },
    400: invalidRequestResponse,
    ...sessionErrors,
    409: leaseLost,
  },
});

const releaseRoute = createRoute({
  method: "post",
  path: "/jobs/{id}/release",
  request: { params: JobParamsSchema, body: body(ReleaseRequestSchema) },
  responses: {
    204: {
      description:
        "Lease returned, job queued again without using an attempt; a side-effect job fails instead",
    },
    400: invalidRequestResponse,
    ...sessionErrors,
    409: leaseLost,
  },
});

const pingRoute = createRoute({
  method: "post",
  path: "/jobs/ping",
  request: { body: body(PingBodySchema) },
  responses: {
    201: json("Ping job enqueued", z.object({ id: z.uuid() })),
    400: invalidRequestResponse,
  },
});

/** Wraps an error thrown by an applier so it is told apart from queue or database errors. */
class ApplyError extends Error {
  constructor(
    readonly type: string,
    cause: unknown,
  ) {
    super("apply failed", { cause });
  }
}

export interface JobRouteOptions {
  apply?: Record<string, Applier>;
  logger?: Logger;
  issues?: IssueRecorder;
}

/** Worker-facing job routes (bearer auth and the `Willy-Session` header) and dashboard job routes. */
export function jobRoutes(
  db: Db,
  now?: () => Date,
  { apply = appliers, logger = silentLogger, issues = noIssues }: JobRouteOptions = {},
) {
  const app = newRouter<WorkerSessionEnv>();
  const clock = () => (now ? { now: now() } : {});
  const guard = (sessionId: string) => ({ ...clock(), sessionId, logger });

  for (const action of ["complete", "fail", "release"]) {
    app.use(
      `/jobs/:id/${action}`,
      workerAuth(db),
      workerSession(db, now ?? (() => new Date()), "header"),
    );
  }

  const queue = app
    .openapi(completeRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { leaseToken, result } = c.req.valid("json");
      const { worker, session } = c.var;
      let outcome: Awaited<ReturnType<typeof complete>>;
      let type = "";
      const committed: AfterCommit[] = [];
      try {
        outcome = await complete(
          db,
          id,
          leaseToken,
          result,
          async (tx, job, appliedAt) => {
            type = job.type;
            try {
              const applier = apply[job.type];
              if (!applier) throw new Error(`no applier for job type ${job.type}`);
              await applier(tx, job, appliedAt, {
                logger,
                issues,
                afterCommit: (fn) => committed.push(fn),
              });
            } catch (err) {
              if (err instanceof InvalidResultError) throw err;
              throw new ApplyError(job.type, err);
            }
          },
          guard(session.id),
        );
      } catch (err) {
        if (!(err instanceof ApplyError)) throw err;
        await issues.record({
          level: "error",
          source: "api",
          kind: `apply:${err.type}`,
          message: errorMessage(err.cause),
          detail: { jobId: id, worker: worker.name },
          err: err.cause,
        });
        return c.json({ error: "apply_failed" }, 500);
      }
      logger.debug({ jobId: id, sessionId: session.id, lost: outcome === "lost" }, "complete");
      if (outcome === "ok") await runAfterCommit(committed, logger, db);
      if (outcome === "lost") return c.json({ error: "lease_lost" }, 409);
      if (outcome !== "ok") {
        const { invalid } = outcome;
        await recordAttempt(
          issues,
          invalid,
          worker.name,
          `invalid result\n${invalid.error}`,
          JobOutcome.Invalid,
        );
        return c.json({ error: "invalid_result", detail: invalid.error }, 422);
      }
      if (isJobType(type)) recordJobFinished(type, JobOutcome.Done);
      return c.body(null, 204);
    })
    .openapi(failRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { leaseToken, error, retryAt, final } = c.req.valid("json");
      const outcome = await fail(db, id, leaseToken, error, {
        ...guard(c.var.session.id),
        retryAt: retryAt === undefined ? undefined : new Date(retryAt),
        final,
      });
      logger.debug({ jobId: id, sessionId: c.var.session.id, lost: outcome === "lost" }, "fail");
      if (outcome === "lost") return c.json({ error: "lease_lost" }, 409);
      await recordAttempt(issues, outcome, c.var.worker.name);
      return c.body(null, 204);
    })
    .openapi(releaseRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { leaseToken, reason } = c.req.valid("json");
      const outcome = await release(db, id, leaseToken, reason, guard(c.var.session.id));
      const lost = outcome === "lost";
      const ended = !lost && "ended" in outcome;
      logger.debug({ jobId: id, sessionId: c.var.session.id, lost, ended }, "release");
      if (outcome === "lost") return c.json({ error: "lease_lost" }, 409);
      if ("ended" in outcome) await recordAttempt(issues, outcome.ended, c.var.worker.name);
      else if (isJobType(outcome.type)) recordJobFinished(outcome.type, JobOutcome.Released);
      return c.body(null, 204);
    });

  const dashboard = newRouter().openapi(pingRoute, async (c) => {
    const payload = c.req.valid("json");
    const { id } = await enqueue(db, JOBS.ping.type, payload, clock());
    return c.json({ id }, 201);
  });

  return queue.route("/", dashboard);
}
