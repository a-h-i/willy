/** Bun.serve options for the API; the idle timeout outlasts the longest claim long-poll. */
export function serveOptions(
  app: { fetch: (request: Request) => Response | Promise<Response> },
  opts: { hostname?: string; port: number },
) {
  return {
    hostname: opts.hostname,
    port: opts.port,
    fetch: (request: Request) => app.fetch(request),
    idleTimeout: 60,
  };
}
