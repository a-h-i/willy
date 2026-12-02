import { type Logger, silentLogger } from "@willy/shared/log";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { companyRoutes } from "./companies/routes";
import { allowedHosts } from "./config";
import type { Db } from "./db/client";
import { hostGuard } from "./host-guard";
import { newRouter } from "./http";
import { errorMessage, type IssueRecorder, noIssues } from "./issues/record";
import { issueRoutes } from "./issues/routes";
import { jobRoutes } from "./jobs/routes";
import { leadRoutes } from "./leads/routes";
import { metricsContentType, metricsMiddleware, metricsText } from "./metrics";
import { BadCursorError } from "./pagination";
import { pipelineRoutes } from "./pipelines/routes";
import { requestLog } from "./request-log";
import { serviceRoutes } from "./services/routes";
import { settingsRoutes } from "./settings/routes";
import { sourceRoutes } from "./sources/routes";
import { workerRoutes } from "./workers/routes";

const DEFAULT_WEB_ORIGIN = "http://127.0.0.1:5173";

export interface AppDeps {
  db: Db;
  now?: () => Date;
  webOrigin?: string;
  allowedHosts?: string[];
  leaseSeconds?: number;
  logger?: Logger;
  issues?: IssueRecorder;
  metrics?: boolean;
}

export function createApp({
  db,
  now,
  webOrigin,
  allowedHosts: hosts,
  leaseSeconds,
  logger = silentLogger,
  issues = noIssues,
  metrics = false,
}: AppDeps) {
  const app = newRouter();
  app.onError(async (err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ error: "invalid_request", issues: [{ message: err.message }] }, err.status);
    }
    if (err instanceof BadCursorError) {
      return c.json(
        { error: "invalid_request", issues: [{ path: ["cursor"], message: "bad cursor" }] },
        400,
      );
    }
    const { method } = c.req;
    const route = routePath(c);
    await issues.record({
      level: "error",
      source: "api",
      kind: "http",
      message: errorMessage(err),
      scope: `${method} ${route}`,
      detail: { method, route, reqId: c.get("reqId" as never) ?? "" },
      err,
    });
    return c.json({ error: "internal" }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  if (metrics) app.use(metricsMiddleware());
  app.use(requestLog(logger));
  app.use(hostGuard(hosts ?? allowedHosts()));
  app.use(cors({ origin: webOrigin ?? process.env.WILLY_WEB_ORIGIN ?? DEFAULT_WEB_ORIGIN }));
  app.get("/health", (c) => c.json({ ok: true }));
  if (metrics) {
    app.get("/metrics", async (c) =>
      c.body(await metricsText(db, logger), 200, { "content-type": metricsContentType }),
    );
  }

  const routed = app
    .route("/", workerRoutes(db, now, { issues }))
    .route("/", serviceRoutes(db, now))
    .route("/", leadRoutes(db, now))
    .route("/", settingsRoutes(db, now))
    .route("/", sourceRoutes(db, now))
    .route("/", companyRoutes(db, now))
    .route("/", issueRoutes(db, now))
    .route("/", pipelineRoutes(db, now))
    .route("/", jobRoutes(db, now, { leaseSeconds, logger, issues }));

  app.doc("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "willy API", version: "0.1.0" },
  });

  return routed;
}

export type AppType = ReturnType<typeof createApp>;
