import { createRoute, z } from "@hono/zod-openapi";
import {
  ClaimedJobSchema,
  ClaimRequestSchema,
  FailRequestSchema,
  HeartbeatRequestSchema,
  HeartbeatResponseSchema,
  JOBS,
  ReleaseRequestSchema,
  ResultRequestSchema,
} from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { workers } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { errorMessage, type IssueRecorder, noIssues, recordExpiredLeases } from "../issues/record";
import { isJobType, JobOutcome, recordJobFinished } from "../metrics";
import { type WorkerEnv, workerAuth } from "../workers/auth";
import { type Applier, appliers } from "./appliers";
import {
  claimLeases,
  complete,
  type EndedAttempt,
  enqueue,
  fail,
  heartbeat,
  LEASE_SECONDS,
  reapExpired,
  release,
} from "./queue";

const POLL_INTERVAL_MS = 1000;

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
const leaseLost = json("Lease lost or held by another worker", ErrorSchema);

const claimRoute = createRoute({
  method: "post",
  path: "/jobs/claim",
  request: { body: body(ClaimRequestSchema) },
  responses: {
    200: json("Leased jobs, possibly none", z.array(ClaimedJobSchema)),
    400: invalidRequestResponse,
    401: json("Missing or invalid worker token", ErrorSchema),
  },
});

const heartbeatRoute = createRoute({
  method: "post",
  path: "/jobs/{id}/heartbeat",
  request: { params: JobParamsSchema, body: body(HeartbeatRequestSchema) },
  responses: {
    200: json("Lease extended", HeartbeatResponseSchema),
    400: invalidRequestResponse,
    401: json("Missing or invalid worker token", ErrorSchema),
    409: leaseLost,
  },
});

const resultRoute = createRoute({
  method: "post",
  path: "/jobs/{id}/result",
  request: { params: JobParamsSchema, body: body(ResultRequestSchema) },
  responses: {
    204: { description: "Result applied, job done" },
    400: invalidRequestResponse,
    401: json("Missing or invalid worker token", ErrorSchema),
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
    401: json("Missing or invalid worker token", ErrorSchema),
    409: leaseLost,
  },
});

const releaseRoute = createRoute({
  method: "post",
  path: "/jobs/{id}/release",
  request: { params: JobParamsSchema, body: body(ReleaseRequestSchema) },
  responses: {
    204: { description: "Lease returned, job queued again without using an attempt" },
    400: invalidRequestResponse,
    401: json("Missing or invalid worker token", ErrorSchema),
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface JobRouteOptions {
  apply?: Record<string, Applier>;
  leaseSeconds?: number;
  logger?: Logger;
  issues?: IssueRecorder;
}

/** Worker-facing queue routes (bearer auth) and dashboard job routes. */
export function jobRoutes(
  db: Db,
  now?: () => Date,
  {
    apply = appliers,
    leaseSeconds = LEASE_SECONDS,
    logger = silentLogger,
    issues = noIssues,
  }: JobRouteOptions = {},
) {
  const app = newRouter<WorkerEnv>();
  const clock = () => (now ? { now: now() } : {});
  const guard = (workerId: string) => ({ ...clock(), workerId });
  const recordAttempt = (
    ended: EndedAttempt,
    worker: string,
    message = ended.error,
    outcome: JobOutcome = ended.failed ? JobOutcome.Failed : JobOutcome.Retried,
  ) => {
    if (isJobType(ended.type)) recordJobFinished(ended.type, outcome);
    return issues.record({
      level: ended.failed ? "error" : "warning",
      source: "job",
      kind: ended.type,
      message,
      detail: { jobId: ended.id, worker },
    });
  };

  app.use("/jobs/claim", workerAuth(db));
  app.use("/jobs/:id/heartbeat", workerAuth(db));
  app.use("/jobs/:id/result", workerAuth(db));
  app.use("/jobs/:id/fail", workerAuth(db));
  app.use("/jobs/:id/release", workerAuth(db));

  const queue = app
    .openapi(claimRoute, async (c) => {
      const { capabilities, max, waitSeconds, prompts } = c.req.valid("json");
      const workerId = c.var.worker.id;
      await db.update(workers).set({ capabilities, prompts }).where(eq(workers.id, workerId));
      const deadline = Date.now() + waitSeconds * 1000;
      for (;;) {
        if (c.req.raw.signal.aborted) return c.json([], 200);
        await recordExpiredLeases(issues, await reapExpired(db, clock()));
        const { jobs: claimed, ended } = await claimLeases(
          db,
          workerId,
          capabilities,
          max,
          leaseSeconds,
          { ...clock(), prompts },
        );
        for (const attempt of ended) await recordAttempt(attempt, c.var.worker.name);
        const remaining = deadline - Date.now();
        if (claimed.length > 0 || remaining <= 0) {
          return c.json(claimed, 200);
        }
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
      }
    })
    .openapi(heartbeatRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { leaseToken } = c.req.valid("json");
      const outcome = await heartbeat(db, id, leaseToken, leaseSeconds, guard(c.var.worker.id));
      if (outcome === "lost") return c.json({ error: "lease_lost" }, 409);
      return c.json({ leaseSeconds }, 200);
    })
    .openapi(resultRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { leaseToken, result } = c.req.valid("json");
      const worker = c.var.worker;
      let outcome: Awaited<ReturnType<typeof complete>>;
      let type = "";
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
              await applier(tx, job, appliedAt, { logger });
            } catch (err) {
              throw new ApplyError(job.type, err);
            }
          },
          guard(worker.id),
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
      if (outcome === "lost") return c.json({ error: "lease_lost" }, 409);
      if (outcome !== "ok") {
        const { invalid } = outcome;
        await recordAttempt(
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
      const { leaseToken, error } = c.req.valid("json");
      const outcome = await fail(db, id, leaseToken, error, guard(c.var.worker.id));
      if (outcome === "lost") return c.json({ error: "lease_lost" }, 409);
      await recordAttempt(outcome, c.var.worker.name);
      return c.body(null, 204);
    })
    .openapi(releaseRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { leaseToken, reason } = c.req.valid("json");
      const outcome = await release(db, id, leaseToken, reason, guard(c.var.worker.id));
      if (outcome === "lost") return c.json({ error: "lease_lost" }, 409);
      if (isJobType(outcome.type)) recordJobFinished(outcome.type, JobOutcome.Released);
      return c.body(null, 204);
    });

  const dashboard = newRouter().openapi(pingRoute, async (c) => {
    const payload = c.req.valid("json");
    const { id } = await enqueue(db, JOBS.ping.type, payload, clock());
    return c.json({ id }, 201);
  });

  return queue.route("/", dashboard);
}
