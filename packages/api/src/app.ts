import { type Logger, silentLogger } from "@willy/shared/log";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { sessionAuth } from "./auth/middleware";
import type { AppOidc } from "./auth/oidc";
import { oidcRoutes } from "./auth/oidc-routes";
import type { PasswordCost, PasswordWork } from "./auth/passwords";
import { authRoutes } from "./auth/routes";
import { newSetupCode } from "./auth/setup-code";
import { type SignInThrottle, signInThrottle } from "./auth/throttle";
import "./companies/facts";
import "./pipelines/nodes";
import { manualRoutes } from "./companies/manual-routes";
import { companyRoutes } from "./companies/routes";
import { allowedHosts, webOrigin as configuredWebOrigin, type NatsConfig } from "./config";
import { contactRoutes } from "./contacts/routes";
import type { Db } from "./db/client";
import { draftRoutes } from "./drafts/routes";
import "./engine";
import { engineRoutes } from "./engine/routes";
import { entryRoutes } from "./entries/routes";
import { exportRoutes } from "./export/routes";
import { hostGuard, isWorkerRoute } from "./host-guard";
import { type AppEnv, newRouter, type SessionEnv } from "./http";
import { httpToolRoutes, httpToolWorkerRoutes } from "./http-tools/routes";
import { insightRoutes } from "./insights/routes";
import { errorMessage, type IssueRecorder, noIssues } from "./issues/record";
import { issueRoutes } from "./issues/routes";
import { queueRoutes } from "./jobs/queue-routes";
import { jobRoutes } from "./jobs/routes";
import { leadRoutes } from "./leads/routes";
import { AS_OF_HEADER } from "./live/as-of";
import { liveTokenRoutes } from "./live/token-routes";
import { mcpRoutes } from "./mcp/server";
import { metricsContentType, metricsMiddleware, metricsText } from "./metrics";
import { offerRoutes } from "./offer/routes";
import { BadCursorError } from "./pagination";
import { requestLog } from "./request-log";
import { robotsRoutes } from "./robots/routes";
import { serviceRoutes } from "./services/routes";
import { settingsRoutes } from "./settings/routes";
import type { ObjectStore } from "./storage/store";
import { userRoutes } from "./users/routes";
import { workerRoutes } from "./workers/routes";
import { sessionRoutes } from "./workers/session-routes";

/** Paths that answer without a session (`/metrics` only when enabled); worker routes have their own auth. */
export const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  "/health",
  "/openapi.json",
  "/metrics",
  "/auth/status",
  "/auth/setup",
  "/auth/login",
  "/auth/logout",
  "/auth/oidc/start",
  "/auth/oidc/callback",
]);

/** The MCP endpoint; it authenticates by personal MCP token alone. */
const MCP_PATH = "/mcp";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Refuses an unsafe method on a non-worker route whose `Origin` is present and not the web origin. */
export function originCheck(webOrigin: string) {
  return createMiddleware(async (c, next) => {
    const origin = c.req.header("origin");
    if (
      origin !== undefined &&
      origin !== webOrigin &&
      UNSAFE_METHODS.has(c.req.method) &&
      !isWorkerRoute(c.req.path)
    ) {
      return c.json({ error: "forbidden_origin" }, 403);
    }
    await next();
  });
}

export interface AppDeps {
  db: Db;
  now?: () => Date;
  webOrigin?: string;
  allowedHosts?: string[];
  leaseSeconds?: number;
  heartbeatSeconds?: number;
  logger?: Logger;
  issues?: IssueRecorder;
  metrics?: boolean;
  setupCode?: string;
  passwordCost?: PasswordCost;
  passwords?: PasswordWork;
  throttle?: SignInThrottle;
  storage?: ObjectStore | null;
  nats?: NatsConfig | null;
  passwordLogin?: boolean;
  oidc?: AppOidc | null;
}

export function createApp({
  db,
  now,
  webOrigin,
  allowedHosts: hosts,
  leaseSeconds,
  heartbeatSeconds,
  logger = silentLogger,
  issues = noIssues,
  metrics = false,
  setupCode = newSetupCode(),
  passwordCost,
  passwords,
  throttle = signInThrottle(),
  storage = null,
  nats = null,
  passwordLogin = true,
  oidc = null,
}: AppDeps) {
  const origin = webOrigin ?? configuredWebOrigin();
  const secure = origin.startsWith("https:");
  const app = newRouter<AppEnv>();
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
      detail: { method, route, reqId: c.get("reqId") ?? "" },
      err,
    });
    return c.json({ error: "internal" }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  if (metrics) app.use(metricsMiddleware());
  app.use(requestLog(logger));
  app.use(hostGuard(hosts ?? allowedHosts()));
  app.use(
    cors({ origin, credentials: true, exposeHeaders: [AS_OF_HEADER, "Content-Disposition"] }),
  );
  app.use(originCheck(origin));
  const isPublic = (path: string) => PUBLIC_PATHS.has(path) && (metrics || path !== "/metrics");
  const ownAuth = (path: string) => isWorkerRoute(path) || path === MCP_PATH;
  const requireSession = sessionAuth(db, now ?? (() => new Date()), secure);
  app.use(
    createMiddleware<SessionEnv>((c, next) =>
      isPublic(c.req.path) || ownAuth(c.req.path) ? next() : requireSession(c, next),
    ),
  );
  app.get("/health", (c) => c.json({ ok: true }));
  if (metrics) {
    app.get("/metrics", async (c) =>
      c.body(await metricsText(db, logger), 200, { "content-type": metricsContentType }),
    );
  }

  const routed = app
    .route(
      "/",
      authRoutes(db, now, {
        setupCode,
        passwordCost,
        passwords,
        throttle,
        secure,
        webOrigin: origin,
        attachments: storage !== null,
        passwordLogin,
        oidcName: oidc?.rules.name ?? null,
      }),
    )
    .route("/", oidcRoutes(db, now ?? (() => new Date()), { oidc, secure, webOrigin: origin }))
    .route("/", userRoutes(db, now, { passwordCost, passwords, throttle, secure, passwordLogin }))
    .route("/", workerRoutes(db, now))
    .route("/", queueRoutes(db, now))
    .route("/", robotsRoutes(db, now))
    .route("/", httpToolWorkerRoutes(db))
    .route("/", sessionRoutes(db, now, { leaseSeconds, heartbeatSeconds, issues }))
    .route("/", serviceRoutes(db, now))
    .route("/", offerRoutes(db, now))
    .route("/", leadRoutes(db, now))
    .route("/", exportRoutes(db, { webOrigin: origin, logger }))
    .route("/", contactRoutes(db, now))
    .route("/", draftRoutes(db, now))
    .route("/", entryRoutes(db, now, { storage, issues }))
    .route("/", settingsRoutes(db))
    .route("/", httpToolRoutes(db, now))
    .route("/", manualRoutes(db, now))
    .route("/", engineRoutes(db, now))
    .route("/", companyRoutes(db))
    .route("/", issueRoutes(db, now))
    .route("/", insightRoutes(db, now))
    .route("/", jobRoutes(db, now, { logger, issues }))
    .route("/", mcpRoutes(db, now ?? (() => new Date()), { logger }))
    .route("/", liveTokenRoutes(nats, now ?? (() => new Date()), origin));

  app.doc("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "willy API", version: "0.1.0" },
  });

  return routed;
}

export type AppType = ReturnType<typeof createApp>;
