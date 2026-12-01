import { OpenAPIHono, z } from "@hono/zod-openapi";
import type { Env } from "hono";

export const ErrorSchema = z.object({ error: z.string() });

export const InvalidRequestSchema = z.object({
  error: z.literal("invalid_request"),
  issues: z.array(z.unknown()),
});

export const invalidRequestResponse = {
  description: "Request failed validation",
  content: { "application/json": { schema: InvalidRequestSchema } },
};

export const InvalidRuleSchema = z.object({
  error: z.literal("invalid_rule"),
  issues: z.array(
    z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }),
  ),
});

export const invalidRuleResponse = {
  description: "Request failed validation or a rule failed the expression checker",
  content: { "application/json": { schema: z.union([InvalidRequestSchema, InvalidRuleSchema]) } },
};

/** An OpenAPIHono router that answers validation failures with 400 `invalid_request`. */
export function newRouter<E extends Env = Env>() {
  return new OpenAPIHono<E>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json({ error: "invalid_request", issues: result.error.issues }, 400);
      }
    },
  });
}
