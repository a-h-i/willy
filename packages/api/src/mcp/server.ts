import {
  type AuthInfo,
  type CallToolResult,
  createMcpHandler,
  type McpRequestContext,
  Server,
} from "@modelcontextprotocol/server";
import { VERSION } from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import type { Db } from "../db/client";
import type { AppEnv } from "../http";
import { authenticateMcpToken, type McpActor } from "../users/mcp-tokens";
import { SERVER_INSTRUCTIONS } from "./instructions";
import { type RateLimiter, rateLimiter } from "./rate-limit";
import { listedTool, TOOLS } from "./registry";
import { failureOf, flagOverBudget, inputError, toolError } from "./results";

const BEARER = /^Bearer (\S+)$/i;

/** The largest request body `/mcp` reads, the SDK's own default. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const TOO_LARGE = { error: "too_large", message: "an MCP request body is at most 4 MiB" };

type McpEnv = {
  Variables: AppEnv["Variables"] & { mcpActor: McpActor; mcpToken: string };
};

const UNAUTHORIZED = {
  error: "unauthorized",
  message: "create a token in Settings › Account › MCP tokens",
};

/** How many non-call requests a token may send per window, as a multiple of its tools/call limit. */
const FLOOD_FACTOR = 10;

const TOOL_NAMES = TOOLS.map((t) => t.name).join(", ");

const LISTED_TOOLS = TOOLS.map(listedTool);

/** The JSON-RPC method of a POST body, read from a copy; null when it has none. */
async function methodOf(request: Request): Promise<string | null> {
  try {
    const body = (await request.clone().json()) as { method?: unknown };
    return typeof body?.method === "string" ? body.method : null;
  } catch {
    return null;
  }
}

type Deps = { db: Db; now: () => Date; logger: Logger; limiter: RateLimiter };

/** Runs one tools/call: the token's rate limit, then the input schema, then the tool. */
async function callTool(
  deps: Deps,
  actor: McpActor,
  name: string,
  args: unknown,
): Promise<CallToolResult> {
  const now = deps.now();
  const taken = deps.limiter.take(actor.tokenId, now.getTime());
  if (!taken.ok) {
    const { retryAfterSeconds } = taken;
    return toolError(
      "rate_limited",
      `at most ${deps.limiter.limit} tool calls a minute per token`,
      `wait ${retryAfterSeconds} s, then retry; batch items to make fewer calls`,
      { retryAfterSeconds },
    );
  }
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return toolError(
      "not_found",
      `no tool named ${name}`,
      `willy's tools are ${TOOL_NAMES}; example: get_offer {"includeInactive":true}`,
    );
  }
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) return inputError(parsed.error.issues, tool, args);
  deps.logger.debug({ tool: name, tokenId: actor.tokenId, userId: actor.userId }, "mcp tool call");
  try {
    const result = await tool.handler(parsed.data, {
      db: deps.db,
      actor,
      now,
      logger: deps.logger,
    });
    return flagOverBudget(result, name, deps.logger);
  } catch (err) {
    deps.logger.error({ ...failureOf(err), tool: name, tokenId: actor.tokenId }, "mcp tool failed");
    return toolError("internal", `${name} failed`, "retry this call");
  }
}

/** A fresh low-level server for one request, acting as the request's token. */
function serverFor(deps: Deps, ctx: McpRequestContext): Server {
  const actor = ctx.authInfo?.extra?.actor as McpActor | undefined;
  if (!actor) throw new Error("mcp request without an authenticated actor");
  const server = new Server(
    { name: "willy", version: VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  server.setRequestHandler("tools/list", async () => ({ tools: LISTED_TOOLS }));
  server.setRequestHandler("tools/call", (request) =>
    callTool(deps, actor, request.params.name, request.params.arguments),
  );
  return server;
}

/** `/mcp`: bearer-only MCP over Streamable HTTP, stateless, serving the 2026-07-28 and 2025 revisions. */
export function mcpRoutes(
  db: Db,
  now: () => Date,
  opts: { logger: Logger; limiter?: RateLimiter },
) {
  const limiter = opts.limiter ?? rateLimiter();
  const flood = rateLimiter(limiter.limit * FLOOD_FACTOR, limiter.windowMs);
  const deps: Deps = { db, now, logger: opts.logger, limiter };
  const handler = createMcpHandler((ctx) => serverFor(deps, ctx), {
    legacy: "stateless",
    onerror: (err) => opts.logger.debug({ err: err.message }, "mcp request rejected"),
  });

  const authenticate = createMiddleware<McpEnv>(async (c, next) => {
    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1];
    const actor = token ? await authenticateMcpToken(db, token, now()) : null;
    if (!token || !actor) {
      return c.json(UNAUTHORIZED, 401, { "www-authenticate": 'Bearer realm="willy"' });
    }
    c.set("mcpToken", token);
    c.set("mcpActor", actor);
    await next();
  });
  const limitBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json(TOO_LARGE, 413),
  });

  return new Hono<McpEnv>()
    .on(["GET", "DELETE"], "/mcp", (c) =>
      c.json({ error: "method_not_allowed" }, 405, { allow: "POST" }),
    )
    .post("/mcp", authenticate, limitBody, async (c) => {
      const actor = c.get("mcpActor");
      if ((await methodOf(c.req.raw)) !== "tools/call") {
        const taken = flood.take(actor.tokenId, now().getTime());
        if (!taken.ok) {
          const retryAfterSeconds = taken.retryAfterSeconds;
          return c.json({ error: "rate_limited", retryAfterSeconds }, 429, {
            "retry-after": String(retryAfterSeconds),
          });
        }
      }
      const authInfo: AuthInfo = {
        token: c.get("mcpToken"),
        clientId: actor.tokenId,
        scopes: [],
        extra: { actor },
      };
      return handler.fetch(c.req.raw, { authInfo });
    });
}
