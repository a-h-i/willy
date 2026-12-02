import type { Logger } from "@willy/shared/log";
import { createMiddleware } from "hono/factory";
import { routePath } from "hono/route";
import type { WorkerEnv } from "./workers/auth";

export interface LogEnv {
  Variables: { log: Logger; reqId: string };
}

const REQUEST_ID = /^[\w.-]{1,128}$/;
const QUIET_ROUTE = /^\/(health|jobs\/claim|jobs\/:id\/|workers\/report$)/;

/** Sets `x-request-id`, `c.var.reqId` and `c.var.log`, and logs one `request` line per finished request. */
export function requestLog(logger: Logger) {
  return createMiddleware<LogEnv>(async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const reqId = incoming && REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
    c.set("reqId", reqId);
    c.set("log", logger.child({ reqId }));
    c.header("x-request-id", reqId);
    const started = performance.now();
    await next();
    c.header("x-request-id", reqId);
    const route = routePath(c);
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
