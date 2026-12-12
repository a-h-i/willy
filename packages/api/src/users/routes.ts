import { createRoute, z } from "@hono/zod-openapi";
import {
  ChangePasswordSchema,
  McpTokenCreatedSchema,
  McpTokenViewSchema,
  NewMcpTokenSchema,
  NewUserPasswordOptionalSchema,
  NewUserSchema,
  ResetPasswordSchema,
  UserPageSchema,
  UserSchema,
} from "@willy/shared";
import type { Context } from "hono";
import { setSessionCookie } from "../auth/middleware";
import {
  defaultPasswords,
  PasswordBusyError,
  type PasswordCost,
  type PasswordWork,
} from "../auth/passwords";
import { BUSY_RETRY_SECONDS, tooManyAttemptsResponse } from "../auth/routes";
import type { SignInThrottle } from "../auth/throttle";
import type { Db } from "../db/client";
import { ErrorSchema, invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { cursorDatetime, PageQuerySchema } from "../pagination";
import { createMcpToken, listMcpTokens, revokeMcpToken } from "./mcp-tokens";
import {
  ActorGoneError,
  addUser,
  changeOwnPassword,
  EmailTakenError,
  listUsers,
  lookedAt,
  resetPassword,
  SelfError,
  setDisabled,
  UserNotFoundError,
  WrongPasswordError,
} from "./repo";

const UserIdParamsSchema = z.object({ id: z.uuid() });

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});

const unauthorizedResponse = errorResponse("No live session, or the signed-in user was disabled");

const listRoute = createRoute({
  method: "get",
  path: "/users",
  request: { query: PageQuerySchema },
  responses: {
    200: {
      description: "Every user, oldest first",
      content: { "application/json": { schema: UserPageSchema } },
    },
    400: invalidRequestResponse,
    401: unauthorizedResponse,
  },
});

const addRoute = createRoute({
  method: "post",
  path: "/users",
  request: {
    body: {
      content: { "application/json": { schema: NewUserPasswordOptionalSchema } },
      required: true,
    },
  },
  responses: {
    201: {
      description: "The user added; the password is required while password sign-in is on",
      content: { "application/json": { schema: UserSchema } },
    },
    400: invalidRequestResponse,
    401: unauthorizedResponse,
    409: errorResponse("A user with this email exists"),
    429: tooManyAttemptsResponse,
  },
});

const toggleResponses = {
  204: { description: "Done" },
  400: invalidRequestResponse,
  401: unauthorizedResponse,
  404: errorResponse("No such user"),
  409: errorResponse("A user cannot disable or enable themselves"),
};

const disableRoute = createRoute({
  method: "post",
  path: "/users/{id}/disable",
  request: { params: UserIdParamsSchema },
  responses: toggleResponses,
});

const enableRoute = createRoute({
  method: "post",
  path: "/users/{id}/enable",
  request: { params: UserIdParamsSchema },
  responses: toggleResponses,
});

const resetRoute = createRoute({
  method: "put",
  path: "/users/{id}/password",
  request: {
    params: UserIdParamsSchema,
    body: { content: { "application/json": { schema: ResetPasswordSchema } }, required: true },
  },
  responses: {
    204: { description: "Password set; the user's sessions ended" },
    400: invalidRequestResponse,
    401: unauthorizedResponse,
    404: errorResponse("No such user"),
    409: errorResponse("A user cannot reset their own password"),
    429: tooManyAttemptsResponse,
  },
});

const changeOwnRoute = createRoute({
  method: "put",
  path: "/auth/password",
  request: {
    body: { content: { "application/json": { schema: ChangePasswordSchema } }, required: true },
  },
  responses: {
    204: { description: "Password changed; other sessions ended and a new cookie set" },
    400: invalidRequestResponse,
    401: unauthorizedResponse,
    403: errorResponse("The current password is wrong"),
    429: tooManyAttemptsResponse,
  },
});

const listTokensRoute = createRoute({
  method: "get",
  path: "/account/mcp-tokens",
  responses: {
    200: {
      description: "Your unrevoked MCP tokens, newest first",
      content: { "application/json": { schema: z.array(McpTokenViewSchema) } },
    },
    401: unauthorizedResponse,
  },
});

const createTokenRoute = createRoute({
  method: "post",
  path: "/account/mcp-tokens",
  request: {
    body: { content: { "application/json": { schema: NewMcpTokenSchema } }, required: true },
  },
  responses: {
    201: {
      description: "The token created, with its secret shown once",
      content: { "application/json": { schema: McpTokenCreatedSchema } },
    },
    400: invalidRequestResponse,
    401: unauthorizedResponse,
    409: errorResponse("You have an unrevoked token with this name"),
  },
});

const revokeTokenRoute = createRoute({
  method: "delete",
  path: "/account/mcp-tokens/{id}",
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    204: { description: "Revoked, or already revoked" },
    400: invalidRequestResponse,
    401: unauthorizedResponse,
    404: errorResponse("You have no such token"),
  },
});

/** How far ahead of the server's clock a looked-at time may be. */
const LOOKED_AT_SKEW_MS = 60_000;

const lookedAtRoute = createRoute({
  method: "put",
  path: "/auth/looked-at",
  request: {
    body: {
      content: { "application/json": { schema: z.object({ at: cursorDatetime }) } },
      required: true,
    },
  },
  responses: {
    204: { description: "Stored when later than the stored time" },
    400: invalidRequestResponse,
    401: unauthorizedResponse,
  },
});

/** The team list and its administration, changing your own password, your MCP tokens and when you last looked at the leads. */
export function userRoutes(
  db: Db,
  now: () => Date = () => new Date(),
  {
    passwordCost,
    passwords = defaultPasswords,
    throttle,
    secure,
    passwordLogin,
  }: {
    passwordCost?: PasswordCost;
    passwords?: PasswordWork;
    throttle: SignInThrottle;
    secure: boolean;
    passwordLogin: boolean;
  },
) {
  const unauthorized = (c: Context<SessionEnv>) => c.json({ error: "unauthorized" }, 401);
  const busy = (c: Context<SessionEnv>) =>
    c.json({ error: "too_many_attempts" as const, retryAfterSeconds: BUSY_RETRY_SECONDS }, 429);

  const toggle = (disabled: boolean) => async (c: Context<SessionEnv>, id: string) => {
    try {
      await setDisabled(db, c.var.user.id, id, disabled, now());
    } catch (err) {
      if (err instanceof ActorGoneError) return unauthorized(c);
      if (err instanceof UserNotFoundError) return c.json({ error: "not_found" }, 404);
      if (err instanceof SelfError) return c.json({ error: "cannot_disable_self" }, 409);
      throw err;
    }
    c.var.log.info(
      { userId: c.var.user.id, targetUserId: id },
      disabled ? "user disabled" : "user enabled",
    );
    return c.body(null, 204);
  };
  const disable = toggle(true);
  const enable = toggle(false);

  return newRouter<SessionEnv>()
    .openapi(listRoute, async (c) =>
      c.json(await listUsers(db, c.req.valid("query"), c.var.user.id), 200),
    )

    .openapi(addRoute, async (c) => {
      const input = c.req.valid("json");
      if (passwordLogin) {
        const checked = NewUserSchema.safeParse(input);
        if (!checked.success) {
          return c.json({ error: "invalid_request" as const, issues: checked.error.issues }, 400);
        }
      }
      try {
        const user = await addUser(
          db,
          c.var.user.id,
          input,
          now(),
          passwordCost,
          passwords,
        );
        c.var.log.info({ userId: c.var.user.id, targetUserId: user.id }, "user added");
        return c.json(user, 201);
      } catch (err) {
        if (err instanceof ActorGoneError) return unauthorized(c);
        if (err instanceof EmailTakenError) return c.json({ error: "email_taken" }, 409);
        if (err instanceof PasswordBusyError) return busy(c);
        throw err;
      }
    })

    .openapi(disableRoute, (c) => disable(c, c.req.valid("param").id))
    .openapi(enableRoute, (c) => enable(c, c.req.valid("param").id))

    .openapi(resetRoute, async (c) => {
      const { id } = c.req.valid("param");
      try {
        await resetPassword(
          db,
          c.var.user.id,
          id,
          c.req.valid("json").password,
          passwordCost,
          passwords,
        );
      } catch (err) {
        if (err instanceof ActorGoneError) return unauthorized(c);
        if (err instanceof UserNotFoundError) return c.json({ error: "not_found" }, 404);
        if (err instanceof SelfError) return c.json({ error: "cannot_reset_self" }, 409);
        if (err instanceof PasswordBusyError) return busy(c);
        throw err;
      }
      c.var.log.info({ userId: c.var.user.id, targetUserId: id }, "password reset");
      return c.body(null, 204);
    })

    .openapi(changeOwnRoute, async (c) => {
      const { current, next } = c.req.valid("json");
      const { id, email } = c.var.user;
      const at = now();
      const retryAfterSeconds = throttle.retryAfterSeconds(email, at);
      if (retryAfterSeconds > 0) {
        return c.json({ error: "too_many_attempts" as const, retryAfterSeconds }, 429);
      }
      try {
        const { token } = await changeOwnPassword(
          db,
          id,
          current,
          next,
          at,
          passwordCost,
          passwords,
        );
        setSessionCookie(c, token, secure);
      } catch (err) {
        if (err instanceof ActorGoneError) return unauthorized(c);
        if (err instanceof WrongPasswordError) {
          throttle.failed(email, at);
          return c.json({ error: "wrong_password" }, 403);
        }
        if (err instanceof PasswordBusyError) return busy(c);
        throw err;
      }
      throttle.succeeded(email);
      c.var.log.info({ userId: id }, "password changed");
      return c.body(null, 204);
    })

    .openapi(listTokensRoute, async (c) => c.json(await listMcpTokens(db, c.var.user.id), 200))

    .openapi(createTokenRoute, async (c) => {
      const userId = c.var.user.id;
      const created = await createMcpToken(db, userId, c.req.valid("json").name, now());
      if (created === "name_taken") return c.json({ error: "name_taken" }, 409);
      c.var.log.info({ userId, tokenId: created.id }, "mcp token created");
      return c.json(created, 201);
    })

    .openapi(revokeTokenRoute, async (c) => {
      const userId = c.var.user.id;
      const { id } = c.req.valid("param");
      const outcome = await revokeMcpToken(db, userId, id, now());
      if (outcome === "not_found") return c.json({ error: "not_found" }, 404);
      if (outcome === "revoked") c.var.log.info({ userId, tokenId: id }, "mcp token revoked");
      return c.body(null, 204);
    })

    .openapi(lookedAtRoute, async (c) => {
      const at = new Date(c.req.valid("json").at);
      if (at.getTime() > now().getTime() + LOOKED_AT_SKEW_MS) {
        return c.json(
          {
            error: "invalid_request" as const,
            issues: [{ path: ["at"], message: "in the future" }],
          },
          400,
        );
      }
      await lookedAt(db, c.var.user.id, at);
      return c.body(null, 204);
    });
}
