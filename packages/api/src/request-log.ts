import type { Logger } from "@willy/shared/log";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { WorkerEnv } from "./workers/auth";

export interface LogEnv {
  Variables: { log: Logger };
}

const REQUEST_ID = /^[\w.-]{1,128}$/;
const QUIET_ROUTE = /^\/(health|jobs\/claim|jobs\/:id\/)/;

/** Sets `x-request-id` and `c.var.log`, and logs one `request` line per finished request. */
export function requestLog(logger: Logger) {
  return createMiddleware<LogEnv>(async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const reqId = incoming && REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
    c.set("log", logger.child({ reqId }));
    c.header("x-request-id", reqId);
    const started = performance.now();
    await next();
    c.header("x-request-id", reqId);
    const route = c.req.routePath;
    const status = c.res.status;
    const worker = (c.var as Partial<WorkerEnv["Variables"]>).worker?.name;
    const level = status >= 500 ? "error" : QUIET_ROUTE.test(route) ? "debug" : "info";
    c.var.log[level](
      {
        reqId,
        method: c.req.method,
        route,
        status,
        durationMs: Math.round(performance.now() - started),
        worker,
      },
      "request",
    );
  });
}

/** The request-scoped logger set by `requestLog`, or `fallback` outside a logged request. */
export function requestLogger(c: Context, fallback: Logger): Logger {
  return (c.get("log" as never) as Logger | undefined) ?? fallback;
}
