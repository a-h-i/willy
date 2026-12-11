import { createMiddleware } from "hono/factory";

const WORKER_ROUTE =
  /^\/(jobs\/[^/]+\/(complete|fail|release)|workers\/robots|workers\/http-tools|workers\/session(\/[^/]+(\/(claim|heartbeat|report))?)?)$/;

/** Whether the path is a worker route, authenticated by its bearer token alone. */
export const isWorkerRoute = (path: string): boolean => WORKER_ROUTE.test(path);

/** Splits `host[:port]` (IPv6 in brackets) into a lowercase host and an optional port. */
function splitHost(value: string): { host: string; port?: string } {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(value.trim().toLowerCase());
  return match ? { host: match[1] ?? "", port: match[2] } : { host: "" };
}

/** Rejects requests whose Host is not allowed, except on bearer-authenticated worker routes. */
export function hostGuard(allowed: string[]) {
  const entries = allowed.map(splitHost).filter((e) => e.host !== "");
  const isAllowed = (value: string) => {
    const { host, port } = splitHost(value);
    return entries.some((e) => e.host === host && (e.port === undefined || e.port === port));
  };
  return createMiddleware(async (c, next) => {
    if (isWorkerRoute(c.req.path)) return next();
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    if (!isAllowed(host)) return c.json({ error: "forbidden_host" }, 403);
    await next();
  });
}
